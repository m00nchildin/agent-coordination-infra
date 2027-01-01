import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import {
  REMOTE_TOOL_LIMITS,
  REMOTE_TOOL_OPS,
  type FindSymbolResult,
  type ListFilesEntry,
  type ListFilesResult,
  type ReadFileResult,
  type RemoteToolErrorCode,
  type RemoteToolOp,
  type SearchMatchItem,
  type SearchResult,
  type SymbolLocationItem
} from '../protocol/remote-tools.js';
import {
  hasHighRiskSecret,
  isSensitiveFilename,
  redactSensitiveText
} from '../runtime/policy-engine.js';

export interface LocalRepoConfig {
  repoId: string;
  rootDir: string;
  allowedSubdirs?: string[];
  allowedExtensions?: string[];
  allowedOps?: RemoteToolOp[];
}

export interface ToolExecutionOutcome {
  ok: boolean;
  data?: Record<string, unknown>;
  errorCode?: RemoteToolErrorCode;
  errorMessage?: string;
  scannedBytes: number;
  elapsedMs: number;
}

class ToolExecError extends Error {
  public readonly code: RemoteToolErrorCode;
  constructor(code: RemoteToolErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const BLOCKED_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  '.hg',
  '.svn',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.idea',
  '.vscode'
]);

const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9'
]);

const TS_JS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

interface NormalizedRepo {
  repoId: string;
  realRoot: string;
  allowedSubdirs: string[];
  allowedExtensions: Set<string> | null;
  allowedOps: Set<RemoteToolOp>;
}

/**
 * Worker-side read-only tool executor.
 * All four operations share a single hardened file-access layer that:
 * - Resolves repoId aliases to local root directories
 * - Rejects absolute paths, traversal, drive letters, UNC/device paths, ADS, symlinks/junctions
 * - Filters out .git, node_modules, .env, private keys, credentials, and binary files
 * - Blocks high-risk credential files and runs DLP redaction BEFORE search or slicing
 */
export class LocalToolExecutor {
  private readonly repos = new Map<string, NormalizedRepo>();

  constructor(configs: LocalRepoConfig[]) {
    for (const cfg of configs) {
      const resolvedRoot = path.resolve(cfg.rootDir);
      const realRoot = fs.existsSync(resolvedRoot) ? fs.realpathSync(resolvedRoot) : resolvedRoot;
      const allowedSubdirs = (cfg.allowedSubdirs ?? [])
        .map((s) => s.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
        .filter(Boolean);
      const allowedExtensions =
        cfg.allowedExtensions && cfg.allowedExtensions.length > 0
          ? new Set(
              cfg.allowedExtensions.map((ext) =>
                ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`
              )
            )
          : null;
      const allowedOps = new Set<RemoteToolOp>(
        cfg.allowedOps && cfg.allowedOps.length > 0 ? cfg.allowedOps : REMOTE_TOOL_OPS
      );

      this.repos.set(cfg.repoId, {
        repoId: cfg.repoId,
        realRoot,
        allowedSubdirs,
        allowedExtensions,
        allowedOps
      });
    }
  }

  public getRepoIds(): string[] {
    return [...this.repos.keys()];
  }

  public getSupportedOps(): RemoteToolOp[] {
    const union = new Set<RemoteToolOp>();
    for (const repo of this.repos.values()) {
      for (const op of repo.allowedOps) union.add(op);
    }
    return [...union];
  }

  public async execute(params: {
    repoId: string;
    op: RemoteToolOp;
    args: Record<string, unknown>;
    maxBytes?: number;
    signal?: AbortSignal;
  }): Promise<ToolExecutionOutcome> {
    const startedAt = Date.now();
    const maxBytes = Math.min(
      params.maxBytes ?? REMOTE_TOOL_LIMITS.MAX_RESULT_BYTES,
      REMOTE_TOOL_LIMITS.MAX_RESULT_BYTES
    );
    const scanState = { scannedFiles: 0, scannedBytes: 0 };

    try {
      const repo = this.repos.get(params.repoId);
      if (!repo) {
        throw new ToolExecError('PATH_UNAVAILABLE', 'Repository alias unavailable');
      }
      if (!repo.allowedOps.has(params.op)) {
        throw new ToolExecError('TOOL_UNSUPPORTED', `Operation "${params.op}" is disabled for this repository`);
      }
      this.checkAborted(params.signal);

      let data: Record<string, unknown>;
      if (params.op === 'list_files') {
        const relDir = typeof params.args.path === 'string' ? params.args.path : '';
        data = this.listFiles(repo, relDir, maxBytes, params.signal) as unknown as Record<string, unknown>;
      } else if (params.op === 'search') {
        const query = String(params.args.query ?? '');
        const relDir = typeof params.args.path === 'string' ? params.args.path : '';
        data = (await this.searchFiles(
          repo,
          query,
          relDir,
          maxBytes,
          scanState,
          params.signal
        )) as unknown as Record<string, unknown>;
      } else if (params.op === 'read_file') {
        const relFile = String(params.args.path ?? '');
        const startLine = Number(params.args.startLine);
        const endLine = Number(params.args.endLine);
        const expectedVersion =
          typeof params.args.expectedVersion === 'string' ? params.args.expectedVersion : undefined;
        data = this.readFileSlice(
          repo,
          relFile,
          startLine,
          endLine,
          expectedVersion,
          maxBytes,
          scanState,
          params.signal
        ) as unknown as Record<string, unknown>;
      } else if (params.op === 'find_symbol') {
        const symbol = String(params.args.symbol ?? '');
        const relPath = typeof params.args.path === 'string' ? params.args.path : '';
        data = (await this.findSymbol(
          repo,
          symbol,
          relPath,
          maxBytes,
          scanState,
          params.signal
        )) as unknown as Record<string, unknown>;
      } else {
        throw new ToolExecError('TOOL_UNSUPPORTED', `Unsupported operation "${String(params.op)}"`);
      }

      const serializedBytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
      if (serializedBytes > maxBytes) {
        throw new ToolExecError('RESPONSE_TOO_LARGE', `Result exceeded ${maxBytes} byte budget`);
      }

      return {
        ok: true,
        data,
        scannedBytes: scanState.scannedBytes,
        elapsedMs: Date.now() - startedAt
      };
    } catch (err) {
      if (err instanceof ToolExecError) {
        return {
          ok: false,
          errorCode: err.code,
          errorMessage: err.message,
          scannedBytes: scanState.scannedBytes,
          elapsedMs: Date.now() - startedAt
        };
      }
      return {
        ok: false,
        errorCode: 'INTERNAL_ERROR',
        errorMessage: 'Tool execution failed',
        scannedBytes: scanState.scannedBytes,
        elapsedMs: Date.now() - startedAt
      };
    }
  }

  private checkAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new ToolExecError('TOOL_CANCELLED', 'Tool invocation was cancelled');
    }
  }

  // ============================================================================
  // Unified Hardened File Access Layer
  // ============================================================================

  /**
   * Validates and resolves a relative path inside `repo.realRoot`, walking every
   * directory segment via `lstatSync` to reject symlinks/junctions, traversal,
   * UNC/device paths, drive letters, and NTFS alternate data streams.
   */
  private resolveSafePath(
    repo: NormalizedRepo,
    rawRelPath: string,
    expectKind: 'dir' | 'file' | 'any'
  ): { absPath: string; relPosix: string; stat: fs.Stats } {
    if (typeof rawRelPath !== 'string') {
      throw new ToolExecError('PATH_UNAVAILABLE', 'Path unavailable');
    }
    const trimmed = rawRelPath.trim();

    // Reject control chars, null bytes, UNC, drive letters, ADS (:), leading slash/backslash
    if (
      trimmed.includes('\0') ||
      trimmed.includes(':') ||
      trimmed.startsWith('/') ||
      trimmed.startsWith('\\') ||
      /^[a-zA-Z]:/.test(trimmed) ||
      /^\\\\/.test(trimmed) ||
      path.isAbsolute(trimmed)
    ) {
      throw new ToolExecError('PATH_UNAVAILABLE', 'Path unavailable');
    }

    const segments = trimmed === '' || trimmed === '.' ? [] : trimmed.split(/[\\/]+/);
    for (const seg of segments) {
      if (
        seg === '' ||
        seg === '.' ||
        seg === '..' ||
        BLOCKED_DIR_NAMES.has(seg) ||
        WINDOWS_RESERVED_NAMES.has(seg.split('.')[0].toUpperCase())
      ) {
        throw new ToolExecError('PATH_UNAVAILABLE', 'Path unavailable');
      }
    }

    // Verify root itself exists and is a directory
    let current = repo.realRoot;
    let currentStat: fs.Stats;
    try {
      currentStat = fs.lstatSync(current);
      if (!currentStat.isDirectory() || currentStat.isSymbolicLink()) {
        throw new ToolExecError('PATH_UNAVAILABLE', 'Path unavailable');
      }
    } catch {
      throw new ToolExecError('PATH_UNAVAILABLE', 'Path unavailable');
    }

    // Walk segment-by-segment checking lstat at every hop to defeat symlinks & junctions
    for (const seg of segments) {
      current = path.join(current, seg);
      try {
        currentStat = fs.lstatSync(current);
      } catch {
        throw new ToolExecError('PATH_UNAVAILABLE', 'Path unavailable');
      }
      if (currentStat.isSymbolicLink()) {
        throw new ToolExecError('PATH_UNAVAILABLE', 'Path unavailable');
      }
    }

    // Confirm realpath stays strictly within realRoot
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(current);
    } catch {
      throw new ToolExecError('PATH_UNAVAILABLE', 'Path unavailable');
    }
    const relCheck = path.relative(repo.realRoot, realTarget);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new ToolExecError('PATH_UNAVAILABLE', 'Path unavailable');
    }

    const relPosix = relCheck.replace(/\\/g, '/');

    if (expectKind === 'dir' && !currentStat.isDirectory()) {
      throw new ToolExecError('PATH_UNAVAILABLE', 'Path unavailable');
    }
    if (expectKind === 'file' && !currentStat.isFile()) {
      throw new ToolExecError('PATH_UNAVAILABLE', 'Path unavailable');
    }

    if (currentStat.isFile()) {
      if (!this.isFileAllowed(repo, relPosix)) {
        throw new ToolExecError('PATH_UNAVAILABLE', 'Path unavailable');
      }
    } else if (currentStat.isDirectory() && relPosix !== '') {
      if (!this.isDirTraversable(repo, relPosix)) {
        throw new ToolExecError('PATH_UNAVAILABLE', 'Path unavailable');
      }
    }

    return { absPath: realTarget, relPosix, stat: currentStat };
  }

  private isDirTraversable(repo: NormalizedRepo, relPosix: string): boolean {
    if (!relPosix) return true;
    const parts = relPosix.split('/');
    if (parts.some((p) => BLOCKED_DIR_NAMES.has(p))) return false;
    if (repo.allowedSubdirs.length === 0) return true;
    // Allow traversing parent prefixes of allowedSubdirs OR inside allowedSubdirs
    return repo.allowedSubdirs.some(
      (allowed) =>
        relPosix === allowed ||
        relPosix.startsWith(`${allowed}/`) ||
        allowed.startsWith(`${relPosix}/`)
    );
  }

  private isFileAllowed(repo: NormalizedRepo, relPosix: string): boolean {
    if (!relPosix) return false;
    const parts = relPosix.split('/');
    if (parts.some((p) => BLOCKED_DIR_NAMES.has(p))) return false;
    if (isSensitiveFilename(relPosix)) return false;

    if (repo.allowedSubdirs.length > 0) {
      const inAllowed = repo.allowedSubdirs.some(
        (allowed) => relPosix === allowed || relPosix.startsWith(`${allowed}/`)
      );
      if (!inAllowed) return false;
    }

    if (repo.allowedExtensions) {
      const ext = path.extname(relPosix).toLowerCase();
      if (!repo.allowedExtensions.has(ext)) return false;
    }

    return true;
  }

  private isBinaryBuffer(buf: Buffer): boolean {
    const sampleLen = Math.min(buf.length, 8192);
    for (let i = 0; i < sampleLen; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  }

  /**
   * Reads a regular file safely, checks size & binary & high-risk secrets,
   * computes content version hash, and applies DLP redaction BEFORE returning text.
   */
  private readSanitizedFile(
    absPath: string,
    stat: fs.Stats,
    scanState: { scannedFiles: number; scannedBytes: number }
  ): {
    text: string;
    version: string;
    redacted: boolean;
    highRiskBlocked: boolean;
    isBinary: boolean;
  } {
    if (!stat.isFile() || stat.size > REMOTE_TOOL_LIMITS.MAX_FILE_BYTES) {
      throw new ToolExecError('PATH_UNAVAILABLE', 'Path unavailable');
    }

    const buf = fs.readFileSync(absPath);
    scanState.scannedFiles += 1;
    scanState.scannedBytes += buf.length;

    if (this.isBinaryBuffer(buf)) {
      return { text: '', version: '', redacted: false, highRiskBlocked: false, isBinary: true };
    }

    const version = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
    const rawText = buf.toString('utf8');

    if (hasHighRiskSecret(rawText)) {
      return { text: '', version, redacted: false, highRiskBlocked: true, isBinary: false };
    }

    const dlp = redactSensitiveText(rawText);
    return {
      text: dlp.redacted,
      version,
      redacted: dlp.findings.length > 0,
      highRiskBlocked: false,
      isBinary: false
    };
  }

  // ============================================================================
  // Tool 1: list_files (single-level, sorted, <= 100 entries)
  // ============================================================================

  private listFiles(
    repo: NormalizedRepo,
    relDir: string,
    maxBytes: number,
    signal?: AbortSignal
  ): ListFilesResult {
    const resolved = this.resolveSafePath(repo, relDir, 'dir');
    let dirEntries: fs.Dirent[];
    try {
      dirEntries = fs.readdirSync(resolved.absPath, { withFileTypes: true });
    } catch {
      throw new ToolExecError('PATH_UNAVAILABLE', 'Path unavailable');
    }

    const visible: ListFilesEntry[] = [];
    for (const dirent of dirEntries) {
      this.checkAborted(signal);
      if (dirent.isSymbolicLink()) continue;
      if (BLOCKED_DIR_NAMES.has(dirent.name)) continue;

      const childRel = resolved.relPosix ? `${resolved.relPosix}/${dirent.name}` : dirent.name;
      const childAbs = path.join(resolved.absPath, dirent.name);
      let childStat: fs.Stats;
      try {
        childStat = fs.lstatSync(childAbs);
      } catch {
        continue;
      }
      if (childStat.isSymbolicLink()) continue;

      if (childStat.isDirectory()) {
        if (!this.isDirTraversable(repo, childRel)) continue;
        visible.push({ path: childRel, kind: 'dir' });
      } else if (childStat.isFile()) {
        if (!this.isFileAllowed(repo, childRel)) continue;
        if (childStat.size > REMOTE_TOOL_LIMITS.MAX_FILE_BYTES) continue;
        visible.push({ path: childRel, kind: 'file', size: childStat.size });
      }
    }

    visible.sort((a, b) => a.path.localeCompare(b.path));

    let truncated = visible.length > REMOTE_TOOL_LIMITS.MAX_LIST_ENTRIES;
    const capped = visible.slice(0, REMOTE_TOOL_LIMITS.MAX_LIST_ENTRIES);

    const entries: ListFilesEntry[] = [];
    for (const item of capped) {
      entries.push(item);
      const candidate: ListFilesResult = {
        path: resolved.relPosix,
        entries,
        truncated: true
      };
      if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > maxBytes) {
        entries.pop();
        truncated = true;
        break;
      }
    }

    return {
      path: resolved.relPosix,
      entries,
      truncated
    };
  }

  // ============================================================================
  // Tool 2: search (plain text, case-sensitive, no regex/shell, <= 20 matches)
  // ============================================================================

  private async searchFiles(
    repo: NormalizedRepo,
    query: string,
    relDir: string,
    maxBytes: number,
    scanState: { scannedFiles: number; scannedBytes: number },
    signal?: AbortSignal
  ): Promise<SearchResult> {
    if (!query) {
      throw new ToolExecError('INVALID_ARGS', 'Search query must be non-empty');
    }

    const start = this.resolveSafePath(repo, relDir, 'any');
    const matches: SearchMatchItem[] = [];
    let truncated = false;

    const filesToScan = this.collectScannableFiles(repo, start.absPath, start.relPosix, start.stat, signal);

    let batchCounter = 0;
    for (const fileItem of filesToScan) {
      this.checkAborted(signal);
      if (++batchCounter % 25 === 0) {
        // Yield periodically so cancellation signals can be processed promptly
        await new Promise<void>((resolve) => setImmediate(resolve));
        this.checkAborted(signal);
      }

      if (
        scanState.scannedFiles >= REMOTE_TOOL_LIMITS.MAX_SCAN_FILES ||
        scanState.scannedBytes >= REMOTE_TOOL_LIMITS.MAX_SCAN_BYTES
      ) {
        truncated = true;
        break;
      }

      let sanitized: ReturnType<LocalToolExecutor['readSanitizedFile']>;
      try {
        sanitized = this.readSanitizedFile(fileItem.absPath, fileItem.stat, scanState);
      } catch {
        continue;
      }
      if (sanitized.isBinary || sanitized.highRiskBlocked) continue;

      const lines = sanitized.text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i];
        if (!lineText.includes(query)) continue;

        if (matches.length >= REMOTE_TOOL_LIMITS.MAX_SEARCH_MATCHES) {
          truncated = true;
          return { matches, truncated };
        }

        const excerpt = this.truncateExcerpt(lineText, query, 180);
        const item: SearchMatchItem = {
          path: fileItem.relPosix,
          line: i + 1,
          excerpt,
          version: sanitized.version,
          redacted: sanitized.redacted
        };

        matches.push(item);
        const candidate: SearchResult = { matches, truncated: true };
        if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > maxBytes) {
          matches.pop();
          truncated = true;
          return { matches, truncated };
        }
      }
    }

    return { matches, truncated };
  }

  private truncateExcerpt(line: string, query: string, maxChars: number): string {
    if (line.length <= maxChars) return line;
    const idx = line.indexOf(query);
    if (idx < 0) return `${line.slice(0, maxChars - 3)}...`;
    const half = Math.floor((maxChars - query.length) / 2);
    const start = Math.max(0, idx - half);
    const end = Math.min(line.length, start + maxChars);
    const prefix = start > 0 ? '...' : '';
    const suffix = end < line.length ? '...' : '';
    return `${prefix}${line.slice(start, end)}${suffix}`;
  }

  // ============================================================================
  // Tool 3: read_file (1-based inclusive, <= 120 lines, version check, byte cap)
  // ============================================================================

  private readFileSlice(
    repo: NormalizedRepo,
    relFile: string,
    startLine: number,
    endLine: number,
    expectedVersion: string | undefined,
    maxBytes: number,
    scanState: { scannedFiles: number; scannedBytes: number },
    signal?: AbortSignal
  ): ReadFileResult {
    this.checkAborted(signal);
    if (
      !Number.isInteger(startLine) ||
      !Number.isInteger(endLine) ||
      startLine < 1 ||
      endLine < startLine ||
      endLine - startLine + 1 > REMOTE_TOOL_LIMITS.MAX_READ_LINES
    ) {
      throw new ToolExecError('INVALID_ARGS', 'Invalid line range');
    }

    const resolved = this.resolveSafePath(repo, relFile, 'file');
    const sanitized = this.readSanitizedFile(resolved.absPath, resolved.stat, scanState);
    if (sanitized.isBinary) {
      throw new ToolExecError('PATH_UNAVAILABLE', 'Path unavailable');
    }
    if (sanitized.highRiskBlocked) {
      throw new ToolExecError(
        'HIGH_RISK_SECRET_BLOCKED',
        'File contains high-risk credentials and is blocked from remote read'
      );
    }
    if (expectedVersion && sanitized.version !== expectedVersion) {
      throw new ToolExecError(
        'STALE_FILE',
        `File version changed (expected ${expectedVersion}, actual ${sanitized.version})`
      );
    }

    const allLines = sanitized.text.split(/\r?\n/);
    const totalLines = allLines.length;
    if (startLine > totalLines) {
      return {
        path: resolved.relPosix,
        startLine,
        endLine: startLine - 1,
        text: '',
        version: sanitized.version,
        redacted: sanitized.redacted,
        truncated: false,
        nextLine: null
      };
    }

    const clampedEnd = Math.min(endLine, totalLines);
    const pickedLines: string[] = [];
    let actualEnd = startLine - 1;
    let truncated = false;

    for (let lineNo = startLine; lineNo <= clampedEnd; lineNo++) {
      const lineStr = allLines[lineNo - 1];
      if (Buffer.byteLength(lineStr, 'utf8') > REMOTE_TOOL_LIMITS.MAX_LINE_BYTES) {
        if (pickedLines.length === 0) {
          throw new ToolExecError(
            'LINE_TOO_LONG',
            `Line ${lineNo} exceeds single-line byte budget (${REMOTE_TOOL_LIMITS.MAX_LINE_BYTES} bytes)`
          );
        }
        truncated = true;
        break;
      }

      pickedLines.push(lineStr);
      const candidate: ReadFileResult = {
        path: resolved.relPosix,
        startLine,
        endLine: lineNo,
        text: pickedLines.join('\n'),
        version: sanitized.version,
        redacted: sanitized.redacted,
        truncated: true,
        nextLine: lineNo + 1
      };
      if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > maxBytes) {
        pickedLines.pop();
        if (pickedLines.length === 0) {
          throw new ToolExecError('LINE_TOO_LONG', `Line ${lineNo} exceeds response byte budget`);
        }
        truncated = true;
        break;
      }
      actualEnd = lineNo;
    }

    const hasMoreInFile = actualEnd < totalLines;
    const nextLine = hasMoreInFile ? actualEnd + 1 : null;
    if (actualEnd < clampedEnd) truncated = true;

    return {
      path: resolved.relPosix,
      startLine,
      endLine: actualEnd,
      text: pickedLines.join('\n'),
      version: sanitized.version,
      redacted: sanitized.redacted,
      truncated,
      nextLine
    };
  }

  // ============================================================================
  // Tool 4: find_symbol (TS/JS static AST declaration locator, no code exec)
  // ============================================================================

  private async findSymbol(
    repo: NormalizedRepo,
    symbol: string,
    relPath: string,
    maxBytes: number,
    scanState: { scannedFiles: number; scannedBytes: number },
    signal?: AbortSignal
  ): Promise<FindSymbolResult> {
    if (!symbol) {
      throw new ToolExecError('INVALID_ARGS', 'Symbol name must be non-empty');
    }

    const start = this.resolveSafePath(repo, relPath, 'any');
    if (start.stat.isFile()) {
      const ext = path.extname(start.relPosix).toLowerCase();
      if (!TS_JS_EXTENSIONS.has(ext)) {
        throw new ToolExecError(
          'UNSUPPORTED_LANGUAGE',
          `find_symbol only supports TS/JS files in v0.4 (got "${ext || 'unknown'}")`
        );
      }
    }

    const filesToScan = this.collectScannableFiles(repo, start.absPath, start.relPosix, start.stat, signal);
    const tsFiles = filesToScan.filter((f) => TS_JS_EXTENSIONS.has(path.extname(f.relPosix).toLowerCase()));

    if (filesToScan.length > 0 && tsFiles.length === 0) {
      throw new ToolExecError(
        'UNSUPPORTED_LANGUAGE',
        'No TS/JS source files found under the requested scope'
      );
    }

    const matches: SymbolLocationItem[] = [];
    let truncated = false;
    let batchCounter = 0;

    for (const fileItem of tsFiles) {
      this.checkAborted(signal);
      if (++batchCounter % 20 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        this.checkAborted(signal);
      }

      if (
        scanState.scannedFiles >= REMOTE_TOOL_LIMITS.MAX_SCAN_FILES ||
        scanState.scannedBytes >= REMOTE_TOOL_LIMITS.MAX_SCAN_BYTES
      ) {
        truncated = true;
        break;
      }

      let sanitized: ReturnType<LocalToolExecutor['readSanitizedFile']>;
      try {
        sanitized = this.readSanitizedFile(fileItem.absPath, fileItem.stat, scanState);
      } catch {
        continue;
      }
      if (sanitized.isBinary || sanitized.highRiskBlocked) continue;
      if (!sanitized.text.includes(symbol)) continue;

      const scriptKind = this.getScriptKind(fileItem.relPosix);
      const sourceFile = ts.createSourceFile(
        fileItem.relPosix,
        sanitized.text,
        ts.ScriptTarget.Latest,
        true,
        scriptKind
      );

      const foundInFile = this.extractSymbolDeclarations(sourceFile, symbol, fileItem.relPosix, sanitized.version);
      for (const loc of foundInFile) {
        if (matches.length >= REMOTE_TOOL_LIMITS.MAX_SEARCH_MATCHES) {
          truncated = true;
          return { matches, truncated };
        }
        matches.push(loc);
        const candidate: FindSymbolResult = { matches, truncated: true };
        if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > maxBytes) {
          matches.pop();
          truncated = true;
          return { matches, truncated };
        }
      }
    }

    return { matches, truncated };
  }

  private getScriptKind(relPosix: string): ts.ScriptKind {
    const ext = path.extname(relPosix).toLowerCase();
    if (ext === '.tsx') return ts.ScriptKind.TSX;
    if (ext === '.jsx') return ts.ScriptKind.JSX;
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
    return ts.ScriptKind.TS;
  }

  private extractSymbolDeclarations(
    sourceFile: ts.SourceFile,
    targetSymbol: string,
    relPosix: string,
    version: string
  ): SymbolLocationItem[] {
    const results: SymbolLocationItem[] = [];

    const record = (node: ts.Node, kind: string, nameNode: ts.Node) => {
      const pos = sourceFile.getLineAndCharacterOfPosition(nameNode.getStart(sourceFile));
      results.push({
        path: relPosix,
        line: pos.line + 1,
        column: pos.character + 1,
        kind,
        name: targetSymbol,
        version
      });
    };

    const visit = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === targetSymbol) {
        record(node, 'function', node.name);
      } else if (ts.isClassDeclaration(node) && node.name?.text === targetSymbol) {
        record(node, 'class', node.name);
      } else if (ts.isInterfaceDeclaration(node) && node.name.text === targetSymbol) {
        record(node, 'interface', node.name);
      } else if (ts.isTypeAliasDeclaration(node) && node.name.text === targetSymbol) {
        record(node, 'type', node.name);
      } else if (ts.isEnumDeclaration(node) && node.name.text === targetSymbol) {
        record(node, 'enum', node.name);
      } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === targetSymbol) {
        record(node, 'variable', node.name);
      } else if (
        ts.isMethodDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === targetSymbol
      ) {
        record(node, 'method', node.name);
      } else if (
        ts.isPropertyDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === targetSymbol
      ) {
        record(node, 'property', node.name);
      }
      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
    return results;
  }

  private collectScannableFiles(
    repo: NormalizedRepo,
    startAbs: string,
    startRel: string,
    startStat: fs.Stats,
    signal?: AbortSignal
  ): Array<{ absPath: string; relPosix: string; stat: fs.Stats }> {
    if (startStat.isFile()) {
      return [{ absPath: startAbs, relPosix: startRel, stat: startStat }];
    }

    const files: Array<{ absPath: string; relPosix: string; stat: fs.Stats }> = [];
    const stack: Array<{ absDir: string; relDir: string }> = [{ absDir: startAbs, relDir: startRel }];

    while (stack.length > 0 && files.length < REMOTE_TOOL_LIMITS.MAX_SCAN_FILES + 1) {
      this.checkAborted(signal);
      const { absDir, relDir } = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        continue;
      }

      entries.sort((a, b) => a.name.localeCompare(b.name));
      const subdirs: Array<{ absDir: string; relDir: string }> = [];

      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (BLOCKED_DIR_NAMES.has(entry.name)) continue;

        const childAbs = path.join(absDir, entry.name);
        const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        let childStat: fs.Stats;
        try {
          childStat = fs.lstatSync(childAbs);
        } catch {
          continue;
        }
        if (childStat.isSymbolicLink()) continue;

        if (childStat.isDirectory()) {
          if (this.isDirTraversable(repo, childRel)) {
            subdirs.push({ absDir: childAbs, relDir: childRel });
          }
        } else if (childStat.isFile()) {
          if (
            this.isFileAllowed(repo, childRel) &&
            childStat.size <= REMOTE_TOOL_LIMITS.MAX_FILE_BYTES
          ) {
            files.push({ absPath: childAbs, relPosix: childRel, stat: childStat });
          }
        }
      }

      // Push subdirs in reverse order so stack pops alphabetically
      for (let i = subdirs.length - 1; i >= 0; i--) {
        stack.push(subdirs[i]);
      }
    }

    return files;
  }
}
