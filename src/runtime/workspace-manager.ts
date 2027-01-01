import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { AppError, type ResourceLeaseRecord } from '../protocol/types.js';
import type { CoordinationStore } from '../store/database.js';

const execFileAsync = promisify(execFile);

const FORBIDDEN_SHELL_CHARS = /[;&|`$<>()\n\r]/;

export interface WorktreeInfo {
  runId: string;
  repoPath: string;
  worktreePath: string;
  branchName: string;
  baseCommit: string;
}

export interface WorktreeDiffResult {
  baseCommit: string;
  changedFiles: Array<{ status: string; path: string }>;
  diff: string;
}

export interface VerificationCommandSpec {
  command: string;
  args?: string[];
}

export interface MergeGateOptions {
  repoPath: string;
  worktreePath: string;
  branchName: string;
  baseCommit: string;
  runId?: string;
  commitMessage?: string;
  verificationCommands?: VerificationCommandSpec[];
  allowedCommandBinaries?: string[];
  verificationTimeoutMs?: number;
}

export interface MergeGateResult {
  merged: boolean;
  stage: 'lease_check' | 'verification' | 'merge' | 'completed';
  rollbackCommit: string;
  mergedCommit?: string;
  changedFiles: string[];
  conflictingLeases?: ResourceLeaseRecord[];
  verificationLogs: Array<{
    command: string;
    ok: boolean;
    exitCode: number;
    stdout: string;
    stderr: string;
  }>;
  error?: string;
}

export interface WorkspaceManagerOptions {
  worktreeBaseDir?: string;
  defaultAllowedBinaries?: string[];
}

/**
 * Manages transactional Git Worktrees, soft resource lease conflict checks,
 * whitelisted verification Merge Gates, and one-click rollback.
 */
export class WorkspaceManager {
  private readonly store?: CoordinationStore;
  private readonly worktreeBaseDir?: string;
  private readonly defaultAllowedBinaries: Set<string>;

  constructor(store?: CoordinationStore, options: WorkspaceManagerOptions = {}) {
    this.store = store;
    this.worktreeBaseDir = options.worktreeBaseDir;
    this.defaultAllowedBinaries = new Set(
      options.defaultAllowedBinaries ?? ['npm', 'npx', 'node', 'pnpm', 'yarn', 'vitest', 'tsc', 'git']
    );
  }

  private async runGit(cwd: string, args: string[]): Promise<string> {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024
    });
    return stdout.trim();
  }

  /**
   * Creates an isolated Git Worktree and dedicated branch for a Run.
   */
  public async createWorktree(params: {
    repoPath: string;
    runId: string;
    baseRef?: string;
  }): Promise<WorktreeInfo> {
    const repoPath = path.resolve(params.repoPath);
    const baseRef = params.baseRef ?? 'HEAD';
    const baseCommit = await this.runGit(repoPath, ['rev-parse', baseRef]);

    const safeRunId = params.runId.replace(/[^a-zA-Z0-9_-]/g, '-');
    const branchName = `coord/${safeRunId}`;
    const baseDir = this.worktreeBaseDir
      ? path.resolve(this.worktreeBaseDir)
      : path.join(repoPath, '.coord-worktrees');
    fs.mkdirSync(baseDir, { recursive: true });
    const worktreePath = path.join(baseDir, safeRunId);

    await this.runGit(repoPath, ['worktree', 'add', '-b', branchName, worktreePath, baseCommit]);

    return {
      runId: params.runId,
      repoPath,
      worktreePath,
      branchName,
      baseCommit
    };
  }

  /**
   * Computes changed files and unified diff in a worktree relative to baseCommit.
   */
  public async getWorktreeDiff(worktreePath: string, baseCommit?: string): Promise<WorktreeDiffResult> {
    const resolved = path.resolve(worktreePath);
    const base = baseCommit ?? (await this.runGit(resolved, ['rev-parse', 'HEAD']));

    const statusOut = await this.runGit(resolved, ['status', '--porcelain']);
    const committedStatus = await this.runGit(resolved, ['diff', '--name-status', base]);

    const fileMap = new Map<string, string>();
    for (const line of committedStatus.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length >= 2) {
        fileMap.set(parts[parts.length - 1], parts[0]);
      }
    }
    for (const line of statusOut.split('\n')) {
      if (!line.trim()) continue;
      const status = line.slice(0, 2).trim() || 'M';
      const filePath = line.slice(3).trim();
      if (filePath) fileMap.set(filePath, status);
    }

    const diff = await this.runGit(resolved, ['diff', base]);

    return {
      baseCommit: base,
      changedFiles: [...fileMap.entries()].map(([p, status]) => ({ status, path: p })),
      diff
    };
  }

  /**
   * Removes an isolated worktree and deletes its temporary branch.
   */
  public async cleanupWorktree(
    repoPath: string,
    worktreePath: string,
    branchName?: string
  ): Promise<void> {
    const resolvedRepo = path.resolve(repoPath);
    const resolvedWt = path.resolve(worktreePath);

    try {
      await this.runGit(resolvedRepo, ['worktree', 'remove', '--force', resolvedWt]);
    } catch {
      if (fs.existsSync(resolvedWt)) {
        fs.rmSync(resolvedWt, { recursive: true, force: true });
      }
      await this.runGit(resolvedRepo, ['worktree', 'prune']).catch(() => undefined);
    }

    if (branchName) {
      await this.runGit(resolvedRepo, ['branch', '-D', branchName]).catch(() => undefined);
    }
  }

  /**
   * Validates that verification commands strictly match the allowed binary whitelist
   * and contain no shell injection metacharacters.
   */
  public validateVerificationCommands(
    commands: VerificationCommandSpec[],
    allowedBinaries?: string[]
  ): void {
    const allowSet = allowedBinaries ? new Set(allowedBinaries) : this.defaultAllowedBinaries;

    for (const spec of commands) {
      const bin = path.win32.basename(spec.command);
      const normalizedBin = bin.replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
      if (!allowSet.has(spec.command) && !allowSet.has(bin) && !allowSet.has(normalizedBin)) {
        throw new AppError(
          400,
          'VERIFICATION_COMMAND_REJECTED',
          `Verification command "${spec.command}" is not in the allowed whitelist`
        );
      }
      if (FORBIDDEN_SHELL_CHARS.test(spec.command)) {
        throw new AppError(
          400,
          'VERIFICATION_COMMAND_REJECTED',
          `Verification command "${spec.command}" contains forbidden shell metacharacters`
        );
      }
      for (const arg of spec.args ?? []) {
        if (FORBIDDEN_SHELL_CHARS.test(arg)) {
          throw new AppError(
            400,
            'VERIFICATION_COMMAND_REJECTED',
            `Verification argument "${arg}" contains forbidden shell metacharacters`
          );
        }
      }
    }
  }

  /**
   * Executes the full Merge Gate:
   * 1. Check soft resource lease conflicts on modified files.
   * 2. Validate and run whitelisted verification commands inside the worktree.
   * 3. Commit worktree changes (if uncommitted) and merge into main repo.
   * 4. Automatically rollback on merge failure; returns rollbackCommit for one-click undo.
   */
  public async mergeWithGate(options: MergeGateOptions): Promise<MergeGateResult> {
    const repoPath = path.resolve(options.repoPath);
    const worktreePath = path.resolve(options.worktreePath);
    const rollbackCommit = await this.runGit(repoPath, ['rev-parse', 'HEAD']);
    const verificationLogs: MergeGateResult['verificationLogs'] = [];

    // Collect changed files
    const diffInfo = await this.getWorktreeDiff(worktreePath, options.baseCommit);
    const changedFiles = diffInfo.changedFiles.map((f) => f.path);

    // 1. Soft Resource Lease conflict check
    if (this.store && options.runId && changedFiles.length > 0) {
      const conflicts = this.store.findConflictingLeases(options.runId, changedFiles);
      if (conflicts.length > 0) {
        return {
          merged: false,
          stage: 'lease_check',
          rollbackCommit,
          changedFiles,
          conflictingLeases: conflicts,
          verificationLogs,
          error: `Merge blocked by ${conflicts.length} conflicting resource lease(s)`
        };
      }
    }

    // 2. Whitelisted verification gate
    const commands = options.verificationCommands ?? [];
    this.validateVerificationCommands(commands, options.allowedCommandBinaries);

    for (const spec of commands) {
      const args = spec.args ?? [];
      const display = [spec.command, ...args].join(' ');
      try {
        const { stdout, stderr } = await execFileAsync(spec.command, args, {
          cwd: worktreePath,
          timeout: options.verificationTimeoutMs ?? 60_000,
          maxBuffer: 5 * 1024 * 1024
        });
        verificationLogs.push({
          command: display,
          ok: true,
          exitCode: 0,
          stdout: stdout.trim(),
          stderr: stderr.trim()
        });
      } catch (err: unknown) {
        const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
        verificationLogs.push({
          command: display,
          ok: false,
          exitCode: typeof e.code === 'number' ? e.code : 1,
          stdout: String(e.stdout ?? '').trim(),
          stderr: String(e.stderr ?? e.message ?? '').trim()
        });
        return {
          merged: false,
          stage: 'verification',
          rollbackCommit,
          changedFiles,
          verificationLogs,
          error: `Verification command failed: ${display}`
        };
      }
    }

    // 3. Stage & commit any uncommitted changes inside the worktree
    const dirtyStatus = await this.runGit(worktreePath, ['status', '--porcelain']);
    if (dirtyStatus.length > 0) {
      await this.runGit(worktreePath, ['add', '-A']);
      await this.runGit(worktreePath, [
        '-c',
        'user.name=Agent Coordinator',
        '-c',
        'user.email=coordinator@local',
        'commit',
        '-m',
        options.commitMessage ?? `coord: apply changes from ${options.branchName}`
      ]);
    }

    // 4. Merge branch into main repo with automatic rollback on failure
    try {
      await this.runGit(repoPath, [
        '-c',
        'user.name=Agent Coordinator',
        '-c',
        'user.email=coordinator@local',
        'merge',
        '--no-ff',
        options.branchName,
        '-m',
        options.commitMessage ?? `Merge ${options.branchName}`
      ]);
      const mergedCommit = await this.runGit(repoPath, ['rev-parse', 'HEAD']);
      return {
        merged: true,
        stage: 'completed',
        rollbackCommit,
        mergedCommit,
        changedFiles,
        verificationLogs
      };
    } catch (err: unknown) {
      await this.runGit(repoPath, ['merge', '--abort']).catch(() => undefined);
      await this.rollbackMerge(repoPath, rollbackCommit);
      return {
        merged: false,
        stage: 'merge',
        rollbackCommit,
        changedFiles,
        verificationLogs,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  /**
   * One-click transactional rollback to a pre-merge commit SHA.
   */
  public async rollbackMerge(repoPath: string, rollbackCommit: string): Promise<string> {
    const resolvedRepo = path.resolve(repoPath);
    await this.runGit(resolvedRepo, ['reset', '--hard', rollbackCommit]);
    return this.runGit(resolvedRepo, ['rev-parse', 'HEAD']);
  }
}
