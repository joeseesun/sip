#!/usr/bin/env bash
# [INPUT]: Optional target mobile repo path (defaults to sibling sip-mobile-webdav-sync).
# [OUTPUT]: Byte-identical copy of ext/sip-sync-core in the mobile repository with checksum verification.
# [POS]: Keeps desktop and mobile repos zero-sibling-dependency while sharing one pure-Rust sync protocol kernel.
# [PROTOCOL]: Update this header on change, then check AGENTS.md
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SRC="$SRC_ROOT/ext/sip-sync-core"
TARGET_REPO="${1:-/Users/joe/Documents/ChatGPT/sip-mobile-webdav-sync}"
DST="$TARGET_REPO/ext/sip-sync-core"

if [[ ! -d "$SRC" ]]; then
  echo "error: missing $SRC" >&2
  exit 1
fi
if [[ ! -d "$TARGET_REPO" ]]; then
  echo "error: missing target repo $TARGET_REPO" >&2
  exit 1
fi

mkdir -p "$DST"
rsync -a --delete --exclude 'target/' --exclude 'Cargo.lock' "$SRC/" "$DST/"

SRC_SUM="$(cd "$SRC" && find . -type f ! -path './target/*' ! -name 'Cargo.lock' | sort | xargs shasum -a 256)"
DST_SUM="$(cd "$DST" && find . -type f ! -path './target/*' ! -name 'Cargo.lock' | sort | xargs shasum -a 256)"
if [[ "$SRC_SUM" != "$DST_SUM" ]]; then
  echo "error: checksum mismatch after vendor sync" >&2
  exit 1
fi
echo "Synced sip-sync-core identically to $DST"
