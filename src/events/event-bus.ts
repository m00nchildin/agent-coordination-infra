import { WS_CLOSE_BACKPRESSURE, type StoredEvent } from '../protocol/types.js';
import type { CoordinationStore } from '../store/database.js';

export interface EventSink {
  send(event: StoredEvent): void | Promise<void>;
  close(code: number, reason: string): void;
}

export interface SubscribeOptions {
  workflowId: string;
  afterSeq: number;
  maxQueueSize?: number;
  replayPageSize?: number;
  /** Optional yield between replay pages to allow live traffic interleaving */
  yieldBetweenPages?: boolean;
}

interface Subscription {
  id: number;
  workflowId: string;
  mode: 'BUFFERING' | 'LIVE';
  closed: boolean;
  maxQueueSize: number;
  lastQueuedSeq: number;
  replayBuffer: StoredEvent[];
  outboundQueue: StoredEvent[];
  flushing: boolean;
  sink: EventSink;
}

/**
 * Gapless EventBus implementing:
 * 1. Register subscriber in BUFFERING state BEFORE querying SQLite.
 * 2. Stream historical events (seq > afterSeq) from SQLite.
 * 3. Deduplicate and drain replayBuffer (dropping seq <= lastQueuedSeq).
 * 4. Switch to LIVE direct push with bounded outbound queue & 4008 backpressure disconnect.
 */
export class GaplessEventBus {
  private readonly store: CoordinationStore;
  private readonly subscribers = new Map<string, Set<Subscription>>();
  private nextSubId = 1;

  constructor(store: CoordinationStore) {
    this.store = store;
  }

  public publish(event: StoredEvent): void {
    const subs = this.subscribers.get(event.workflowId);
    if (!subs || subs.size === 0) return;

    for (const sub of [...subs]) {
      if (sub.closed) continue;

      if (sub.mode === 'BUFFERING') {
        if (sub.replayBuffer.length >= sub.maxQueueSize) {
          this.disconnectBackpressure(sub);
          continue;
        }
        sub.replayBuffer.push(event);
      } else {
        this.enqueueLive(sub, event);
      }
    }
  }

  public subscribe(options: SubscribeOptions, sink: EventSink): { unsubscribe: () => void } {
    const sub: Subscription = {
      id: this.nextSubId++,
      workflowId: options.workflowId,
      mode: 'BUFFERING',
      closed: false,
      maxQueueSize: options.maxQueueSize ?? 256,
      lastQueuedSeq: options.afterSeq,
      replayBuffer: [],
      outboundQueue: [],
      flushing: false,
      sink
    };

    // Step 1: register in BUFFERING mode synchronously BEFORE querying SQLite
    let set = this.subscribers.get(options.workflowId);
    if (!set) {
      set = new Set();
      this.subscribers.set(options.workflowId, set);
    }
    set.add(sub);

    // Kick off Steps 2-4 asynchronously
    void this.runReplayAndSwitchToLive(
      sub,
      options.replayPageSize ?? 200,
      options.yieldBetweenPages ?? true
    );

    return {
      unsubscribe: () => this.cleanup(sub)
    };
  }

  public getSubscriberCount(workflowId: string): number {
    return this.subscribers.get(workflowId)?.size ?? 0;
  }

  private async runReplayAndSwitchToLive(
    sub: Subscription,
    pageSize: number,
    yieldBetweenPages: boolean
  ): Promise<void> {
    try {
      // Step 2: Replay persisted history from SQLite
      let cursor = sub.lastQueuedSeq;
      while (!sub.closed) {
        const batch = this.store.listEventsAfter(sub.workflowId, cursor, pageSize);
        if (batch.length === 0) break;

        for (const ev of batch) {
          if (sub.closed) return;
          if (ev.seq <= sub.lastQueuedSeq) continue;
          sub.lastQueuedSeq = ev.seq;
          await sub.sink.send(ev);
          if (sub.closed) return;
        }

        cursor = batch[batch.length - 1].seq;
        if (batch.length < pageSize) break;

        if (yieldBetweenPages) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }

      if (sub.closed) return;

      // Step 3: Synchronously drain replayBuffer, dropping duplicates already sent from DB
      const buffered = sub.replayBuffer;
      sub.replayBuffer = [];
      for (const ev of buffered) {
        if (ev.seq <= sub.lastQueuedSeq) continue;
        this.enqueueLive(sub, ev);
        if (sub.closed) return;
      }

      // Step 4: Switch to LIVE mode
      sub.mode = 'LIVE';
    } catch {
      this.cleanup(sub);
    }
  }

  private enqueueLive(sub: Subscription, event: StoredEvent): void {
    if (sub.closed) return;
    if (event.seq <= sub.lastQueuedSeq) return;

    if (sub.outboundQueue.length >= sub.maxQueueSize) {
      this.disconnectBackpressure(sub);
      return;
    }

    sub.lastQueuedSeq = event.seq;
    sub.outboundQueue.push(event);
    if (!sub.flushing) {
      void this.flushOutbound(sub);
    }
  }

  private async flushOutbound(sub: Subscription): Promise<void> {
    sub.flushing = true;
    try {
      while (!sub.closed && sub.outboundQueue.length > 0) {
        const next = sub.outboundQueue.shift()!;
        await sub.sink.send(next);
      }
    } catch {
      this.cleanup(sub);
    } finally {
      sub.flushing = false;
    }
  }

  private disconnectBackpressure(sub: Subscription): void {
    if (sub.closed) return;
    this.cleanup(sub);
    try {
      sub.sink.close(WS_CLOSE_BACKPRESSURE, 'BACKPRESSURE_DISCONNECT');
    } catch {
      // ignore close errors on already closed sinks
    }
  }

  private cleanup(sub: Subscription): void {
    sub.closed = true;
    sub.replayBuffer = [];
    sub.outboundQueue = [];
    const set = this.subscribers.get(sub.workflowId);
    if (set) {
      set.delete(sub);
      if (set.size === 0) {
        this.subscribers.delete(sub.workflowId);
      }
    }
  }
}
