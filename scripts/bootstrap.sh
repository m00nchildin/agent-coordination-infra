#!/usr/bin/env bash
set -euo pipefail

# One-line remote bootstrap for Agent Coordination Infra (macOS / Linux)
# Usage:
#   Control Plane:
#     curl -fsSL https://raw.githubusercontent.com/m00nchildin/agent-coordination-infra/main/scripts/bootstrap.sh | bash
#   Remote Worker:
#     curl -fsSL https://raw.githubusercontent.com/m00nchildin/agent-coordination-infra/main/scripts/bootstrap.sh | bash -s -- worker \
#       --control-plane ws://192.168.1.100:4600/v1/nodes/connect --node-id mac-worker --token my-secret-token

REPO_URL="${COORD_REPO_URL:-https://github.com/m00nchildin/agent-coordination-infra.git}"
BRANCH="${COORD_BRANCH:-main}"
INSTALL_DIR="${COORD_INSTALL_DIR:-$HOME/.agent-coordination-infra}"

MODE="server"
if [[ $# -gt 0 && ( "$1" == "server" || "$1" == "worker" ) ]]; then
  MODE="$1"
  shift
fi

command -v git >/dev/null 2>&1 || { echo "[error] git is required. Please install git first." >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "[error] Node.js 22+ is required. Please install Node.js 22 LTS first." >&2; exit 1; }

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [[ "$NODE_MAJOR" -lt 22 ]]; then
  echo "[error] Node.js 22+ is required (found v$(node -v))." >&2
  exit 1
fi

if [[ -d "$INSTALL_DIR/.git" ]]; then
  echo "[bootstrap] Updating existing repo in $INSTALL_DIR ..."
  git -C "$INSTALL_DIR" fetch origin "$BRANCH"
  git -C "$INSTALL_DIR" checkout "$BRANCH"
  git -C "$INSTALL_DIR" pull --ff-only origin "$BRANCH"
else
  echo "[bootstrap] Cloning $REPO_URL into $INSTALL_DIR ..."
  mkdir -p "$(dirname "$INSTALL_DIR")"
  git clone --branch "$BRANCH" --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

cd "$INSTALL_DIR"

if [[ -f package-lock.json ]]; then
  echo "[bootstrap] Installing dependencies (npm ci) ..."
  npm ci --no-audit --no-fund
else
  echo "[bootstrap] Installing dependencies (npm install) ..."
  npm install --no-audit --no-fund
fi

echo "[bootstrap] Building TypeScript bundle ..."
npm run build

if [[ "$MODE" == "worker" ]]; then
  echo "[bootstrap] Starting Remote Worker Daemon ..."
  exec node dist/src/worker/daemon.js "$@"
else
  echo "[bootstrap] Starting Control Plane Server ..."
  exec node dist/src/index.js "$@"
fi
