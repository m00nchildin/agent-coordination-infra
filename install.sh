#!/usr/bin/env bash
# Install the published native bundle. Compatible with macOS Bash 3.2.
set -euo pipefail

fail() { echo "Install failed: $*" >&2; exit 1; }
download() { curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 15 "$1" -o "$2"; }
verify() {
  local actual
  if command -v sha256sum >/dev/null; then
    actual=$(sha256sum < "$1")
  else
    actual=$(shasum -a 256 < "$1")
  fi
  [[ ${actual%% *} == "$2" ]] || fail "SHA-256 mismatch for $1"
}

main() {
  local mode="${1:-server}" platform node_file node_hash version asset digest target
  case "$mode" in
    server|worker|install) if (( $# )); then shift; fi ;;
    *) fail "Usage: bash install.sh [server|worker|install] [worker options]" ;;
  esac
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) platform=darwin-arm64 ;;
    Linux-x86_64) platform=linux-x64 ;;
    *) fail "Supported platforms: Apple Silicon macOS and Linux x64 (glibc)" ;;
  esac
  umask 077
  local root="${COORD_INSTALL_DIR:-$HOME/.agent-coordination}"
  mkdir -p "$root"
  root=$(cd "$root" && pwd -P)
  work=$(mktemp -d "$root/.install.XXXXXXXX")
  trap 'rm -rf -- "$work"' EXIT

  local node_bin="$root/node22/bin/node"
  if [[ ! -x "$node_bin" ]]; then
    if command -v node >/dev/null && [[ $(node -p 'process.versions.node.split(".")[0]+"-"+process.platform+"-"+process.arch') == "22-$platform" ]]; then
      node_bin=$(command -v node)
    else
      echo "Downloading private Node.js 22..."
      local dist=https://nodejs.org/dist/latest-v22.x
      download "$dist/SHASUMS256.txt" "$work/sums"
      read -r node_hash node_file < <(awk -v suffix="-$platform.tar.gz" 'index($2,suffix) {print $1, $2; exit}' "$work/sums")
      [[ $node_file =~ ^node-v22\.[0-9]+\.[0-9]+-$platform\.tar\.gz$ ]] || fail "Invalid Node.js manifest"
      download "$dist/$node_file" "$work/node.tar.gz"
      verify "$work/node.tar.gz" "$node_hash"
      mkdir "$work/node22"
      tar -xzf "$work/node.tar.gz" -C "$work/node22" --strip-components=1 "${node_file%.tar.gz}/bin/node"
      "$work/node22/bin/node" -v
      "$work/node22/bin/node" -e 'require("fs").renameSync(process.argv[1],process.argv[2])' "$work/node22" "$root/node22" || [[ -x "$node_bin" ]]
    fi
  fi

  local repo=m00nchildin/agent-coordination-infra
  download "https://api.github.com/repos/$repo/releases/latest" "$work/release.json"
  "$node_bin" - "$work/release.json" "$platform" > "$work/asset" <<'JS'
const release = require(process.argv[2]);
const version = release.tag_name;
if (!/^v\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid release tag');
const name = 'agent-coordination-infra-' + version.slice(1) + '-' + process.argv[3] + '-offline.tar.gz';
const asset = release.assets.find(item => item.name === name);
if (!/^sha256:[a-f0-9]{64}$/.test(asset?.digest)) throw Error('Missing release or checksum: ' + name);
console.log(version, name, asset.digest.slice(7));
JS
  read -r version asset digest < "$work/asset"
  target="$root/$version-$platform-${digest:0:12}"
  if [[ ! -d "$target" ]]; then
    echo "Installing $version ($platform)..."
    download "https://github.com/$repo/releases/download/$version/$asset" "$work/app.tar.gz"
    verify "$work/app.tar.gz" "$digest"
    mkdir "$work/app"
    tar -xzf "$work/app.tar.gz" -C "$work/app" --strip-components=1
    (cd "$work/app" && "$node_bin" -e 'require("typescript"); new (require("better-sqlite3"))(":memory:").close()')
    [[ -f "$work/app/dist/src/index.js" && -f "$work/app/dist/src/worker/daemon.js" ]] || fail "Incomplete release"
    "$node_bin" -e 'require("fs").renameSync(process.argv[1],process.argv[2])' "$work/app" "$target" || [[ -d "$target" ]]
  fi

  printf 'Installed %s in %s\n' "$version" "$target"
  export COORD_DB_PATH="${COORD_DB_PATH:-$root/coordination.db}"
  if [[ $mode == install ]]; then
    printf 'Start: COORD_DB_PATH=%q %q %q\n' "$COORD_DB_PATH" "$node_bin" "$target/dist/src/index.js"
    return
  fi
  local entry=index.js
  if [[ $mode == worker ]]; then entry=worker/daemon.js; fi
  rm -rf -- "$work"
  trap - EXIT
  exec "$node_bin" "$target/dist/src/$entry" "$@"
}

main "$@"
