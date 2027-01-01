import type { GaplessEventBus } from '../events/event-bus.js';
import { AppError, type NodeRecord } from '../protocol/types.js';
import type { CoordinationStore } from '../store/database.js';

export interface NodeSchedulerOptions {
  heartbeatTimeoutMs?: number;
  sweepIntervalMs?: number;
}

/**
 * Selects eligible ONLINE nodes based on task `selector` labels, agent capability,
 * and available slot capacity, and monitors remote node heartbeats for eviction.
 * Always excludes `tools-only` nodes from general Agent Run scheduling.
 */
export class NodeScheduler {
  private readonly store: CoordinationStore;
  private readonly eventBus: GaplessEventBus;
  private readonly heartbeatTimeoutMs: number;
  private readonly sweepIntervalMs: number;
  private sweepTimer?: NodeJS.Timeout;

  constructor(
    store: CoordinationStore,
    eventBus: GaplessEventBus,
    options: NodeSchedulerOptions = {}
  ) {
    this.store = store;
    this.eventBus = eventBus;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 30_000;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 10_000;
  }

  private isToolsOnlyNode(node: NodeRecord): boolean {
    const labels = this.parseLabels(node.labels_json);
    if (labels.mode === 'tools-only') return true;
    if (Array.isArray(labels.agents) && labels.agents.length === 0) return true;
    return false;
  }

  /**
   * Selects the best ONLINE node matching `selector` and supporting `agentType`.
   * Reserved metadata keys (such as `forkedFromTaskId`, `forkAfterSeq`, `stage`)
   * are ignored unless explicitly matching node labels.
   */
  public selectNode(selector: Record<string, unknown>, agentType: string): NodeRecord {
    const nodes = this.store
      .listNodes()
      .filter((n) => n.status === 'ONLINE' && !this.isToolsOnlyNode(n));

    // Explicit nodeId pin takes highest precedence
    if (typeof selector.nodeId === 'string' && selector.nodeId.length > 0) {
      const pinned = nodes.find((n) => n.id === selector.nodeId);
      if (!pinned) {
        throw new AppError(
          503,
          'NO_ELIGIBLE_NODE',
          `Pinned node "${selector.nodeId}" is not ONLINE or does not accept agent runs`
        );
      }
      if (pinned.active_slots >= pinned.max_slots) {
        throw new AppError(
          503,
          'NO_ELIGIBLE_NODE',
          `Pinned node "${selector.nodeId}" has no available slots (${pinned.active_slots}/${pinned.max_slots})`
        );
      }
      return pinned;
    }

    const matchKeys = Object.entries(selector).filter(
      ([k]) => !['forkedFromTaskId', 'forkAfterSeq', 'stage', 'nodeId'].includes(k)
    );

    const eligible = nodes.filter((node) => {
      if (node.active_slots >= node.max_slots) return false;
      const labels = this.parseLabels(node.labels_json);

      // Check agent capability if node advertises `agents` list
      if (Array.isArray(labels.agents) && !labels.agents.includes(agentType)) {
        return false;
      }

      // Check every selector constraint against node labels
      for (const [key, expected] of matchKeys) {
        if (key === 'kind') {
          if (node.kind !== expected) return false;
          continue;
        }
        const actual = labels[key];
        if (Array.isArray(actual)) {
          if (!actual.includes(expected)) return false;
        } else if (actual !== expected) {
          return false;
        }
      }

      return true;
    });

    if (eligible.length === 0) {
      throw new AppError(
        503,
        'NO_ELIGIBLE_NODE',
        `No ONLINE node matches selector ${JSON.stringify(selector)} for agent "${agentType}"`
      );
    }

    // Sort by utilization ratio ascending; when no constraints are specified, prefer local-worker on ties
    eligible.sort((a, b) => {
      const ratioA = a.active_slots / Math.max(1, a.max_slots);
      const ratioB = b.active_slots / Math.max(1, b.max_slots);
      if (ratioA !== ratioB) return ratioA - ratioB;
      if (matchKeys.length === 0) {
        if (a.id === 'local-worker') return -1;
        if (b.id === 'local-worker') return 1;
      }
      return a.id.localeCompare(b.id);
    });

    return eligible[0];
  }

  /**
   * Evicts remote nodes whose heartbeat has expired and reconciles their active runs to INTERRUPTED.
   */
  public sweepStaleNodes(timeoutMs = this.heartbeatTimeoutMs): {
    evictedNodeIds: string[];
    reconciledRunIds: string[];
  } {
    const cutoff = Date.now() - timeoutMs;
    const remoteNodes = this.store
      .listNodes()
      .filter((n) => n.kind === 'remote' && n.status === 'ONLINE' && n.last_heartbeat_at <= cutoff);

    const evictedNodeIds: string[] = [];
    const reconciledRunIds: string[] = [];

    for (const node of remoteNodes) {
      const res = this.store.reconcileOfflineNodeRuns(node.id);
      evictedNodeIds.push(node.id);
      reconciledRunIds.push(...res.reconciledRunIds);
      for (const ev of res.events) {
        this.eventBus.publish(ev);
      }
    }

    return { evictedNodeIds, reconciledRunIds };
  }

  public startHeartbeatMonitor(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      this.sweepStaleNodes();
    }, this.sweepIntervalMs);
    this.sweepTimer.unref?.();
  }

  public stopHeartbeatMonitor(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  private parseLabels(raw: string): Record<string, unknown> {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
}
