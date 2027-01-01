import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { AppError } from '../protocol/types.js';

const execFileAsync = promisify(execFile);

export interface PortablePatchBundle {
  baseCommit: string;
  changedFiles: string[];
  patch: string;
  sha256: string;
}

/**
 * Exports a portable, SHA-256 verified unified git patch from a remote worker's worktree
 * (including untracked files via `git add -N` or staging) so it can be synced across devices
 * through the Artifact Blackboard without shared disk.
 */
export async function exportWorktreePatch(
  worktreePath: string,
  baseCommit?: string
): Promise<PortablePatchBundle> {
  const cwd = path.resolve(worktreePath);
  const base =
    baseCommit ??
    (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim();

  // Include newly created untracked files in `git diff` via intent-to-add
  const untracked = (
    await execFileAsync('git', ['ls-files', '--others', '--exclude-standard'], { cwd })
  ).stdout
    .trim()
    .split('\n')
    .filter(Boolean);

  if (untracked.length > 0) {
    await execFileAsync('git', ['add', '-N', '--', ...untracked], { cwd });
  }

  const patch = (
    await execFileAsync('git', ['diff', '--binary', base], {
      cwd,
      maxBuffer: 20 * 1024 * 1024
    })
  ).stdout;

  const changedFiles = (
    await execFileAsync('git', ['diff', '--name-only', base], { cwd })
  ).stdout
    .trim()
    .split('\n')
    .filter(Boolean);

  const sha256 = crypto.createHash('sha256').update(patch, 'utf8').digest('hex');

  return {
    baseCommit: base,
    changedFiles,
    patch,
    sha256
  };
}

/**
 * Verifies SHA-256 integrity and atomically applies a portable patch bundle
 * into a target worktree on another machine (with pre-flight `git apply --check`).
 */
export async function applyPatchToWorktree(params: {
  worktreePath: string;
  patch: string;
  expectedSha256?: string;
}): Promise<{ applied: boolean; sha256: string }> {
  const actualSha256 = crypto.createHash('sha256').update(params.patch, 'utf8').digest('hex');
  if (params.expectedSha256 && params.expectedSha256 !== actualSha256) {
    throw new AppError(
      400,
      'PATCH_CHECKSUM_MISMATCH',
      `Patch SHA-256 mismatch: expected ${params.expectedSha256}, got ${actualSha256}`
    );
  }

  if (!params.patch.trim()) {
    return { applied: true, sha256: actualSha256 };
  }

  const cwd = path.resolve(params.worktreePath);
  const tmpFile = path.join(os.tmpdir(), `coord-patch-${crypto.randomUUID().slice(0, 8)}.patch`);
  fs.writeFileSync(tmpFile, params.patch, 'utf8');

  try {
    await execFileAsync('git', ['apply', '--check', tmpFile], { cwd });
    await execFileAsync('git', ['apply', tmpFile], { cwd });
    return { applied: true, sha256: actualSha256 };
  } catch (err: unknown) {
    throw new AppError(
      409,
      'PATCH_APPLY_CONFLICT',
      `Failed to apply patch cleanly: ${err instanceof Error ? err.message : String(err)}`
    );
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}
