import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const args = new Set(process.argv.slice(2));
const includeNodeModules = args.has('--include-node-modules');

const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version || '0.0.0';
const platformTag = `${process.platform}-${process.arch}`;
const bundleName = includeNodeModules
  ? `${pkg.name}-${version}-${platformTag}-offline`
  : `${pkg.name}-${version}-portable`;

const releaseRoot = path.join(rootDir, 'release');
const stageDir = path.join(releaseRoot, bundleName);

function run(cmd, cmdArgs, cwd = rootDir) {
  execFileSync(cmd, cmdArgs, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });
}

console.log(`[package] Building TypeScript output...`);
run('npm', ['run', 'build']);

fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(path.join(stageDir, 'dist'), { recursive: true });

// Copy compiled runtime only (exclude compiled tests)
fs.cpSync(path.join(rootDir, 'dist', 'src'), path.join(stageDir, 'dist', 'src'), {
  recursive: true
});

for (const script of ['install.sh', 'install.ps1']) {
  fs.copyFileSync(path.join(rootDir, script), path.join(stageDir, script));
}

// Write clean production-only package.json
const prodPkg = {
  name: pkg.name,
  version: pkg.version,
  description: pkg.description,
  type: 'module',
  engines: {
    node: '>=22.0.0'
  },
  scripts: {
    start: 'node dist/src/index.js',
    worker: 'node dist/src/worker/daemon.js'
  },
  dependencies: pkg.dependencies
};
fs.writeFileSync(
  path.join(stageDir, 'package.json'),
  `${JSON.stringify(prodPkg, null, 2)}\n`,
  'utf8'
);

const lockfilePath = path.join(rootDir, 'package-lock.json');
if (fs.existsSync(lockfilePath)) {
  fs.copyFileSync(lockfilePath, path.join(stageDir, 'package-lock.json'));
}

// Convenience launchers inside the release bundle
const runServerSh = `#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ ! -d node_modules ]]; then
  echo "[run-server] Installing production dependencies..."
  npm install --omit=dev --no-audit --no-fund
fi
exec node dist/src/index.js "$@"
`;

const runWorkerSh = `#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ ! -d node_modules ]]; then
  echo "[run-worker] Installing production dependencies..."
  npm install --omit=dev --no-audit --no-fund
fi
exec node dist/src/worker/daemon.js "$@"
`;

const runServerPs1 = `$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
if (-not (Test-Path "node_modules")) {
  Write-Host "[run-server] Installing production dependencies..."
  npm install --omit=dev --no-audit --no-fund
}
& node dist/src/index.js @args
`;

const runWorkerPs1 = `$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
if (-not (Test-Path "node_modules")) {
  Write-Host "[run-worker] Installing production dependencies..."
  npm install --omit=dev --no-audit --no-fund
}
& node dist/src/worker/daemon.js @args
`;

fs.writeFileSync(path.join(stageDir, 'run-server.sh'), runServerSh, { mode: 0o755 });
fs.writeFileSync(path.join(stageDir, 'run-worker.sh'), runWorkerSh, { mode: 0o755 });
fs.writeFileSync(path.join(stageDir, 'run-server.ps1'), runServerPs1, 'utf8');
fs.writeFileSync(path.join(stageDir, 'run-worker.ps1'), runWorkerPs1, 'utf8');

if (includeNodeModules) {
  console.log(`[package] Installing production node_modules inside bundle (${platformTag})...`);
  if (fs.existsSync(path.join(stageDir, 'package-lock.json'))) {
    run('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], stageDir);
  } else {
    run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], stageDir);
  }
}

let archivePath;
if (process.platform === 'win32') {
  archivePath = path.join(releaseRoot, `${bundleName}.zip`);
  fs.rmSync(archivePath, { force: true });
  run('powershell', [
    '-NoProfile',
    '-Command',
    `Compress-Archive -Path "${stageDir}" -DestinationPath "${archivePath}" -Force`
  ]);
} else {
  archivePath = path.join(releaseRoot, `${bundleName}.tar.gz`);
  fs.rmSync(archivePath, { force: true });
  run('tar', ['-czf', archivePath, '-C', releaseRoot, bundleName]);
}

const stat = fs.statSync(archivePath);
const sizeMb = (stat.size / (1024 * 1024)).toFixed(2);
console.log(`[package] Artifact ready: ${archivePath} (${sizeMb} MB)`);
