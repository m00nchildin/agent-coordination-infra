import { execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';

/**
 * Terminates a subprocess and its entire process tree across platforms:
 * - POSIX (Linux/macOS): sends SIGTERM to `-pgid`, escalating to SIGKILL after gracePeriodMs.
 * - Windows: invokes `taskkill /PID <pid> /T /F` to reap child & grandchild processes.
 */
export function terminateProcessTree(
  child: ChildProcessWithoutNullStreams,
  gracePeriodMs: number
): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };

    child.once('exit', finish);

    const sendSignal = (sig: NodeJS.Signals) => {
      try {
        if (process.platform !== 'win32' && child.pid) {
          process.kill(-child.pid, sig);
        } else if (process.platform === 'win32' && child.pid) {
          execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => undefined);
        } else {
          child.kill(sig);
        }
      } catch {
        // Process already exited
      }
    };

    sendSignal('SIGTERM');

    const killTimer = setTimeout(() => {
      sendSignal('SIGKILL');
      setTimeout(finish, 100);
    }, Math.max(50, gracePeriodMs));
  });
}
