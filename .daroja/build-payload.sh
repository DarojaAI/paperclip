#!/bin/bash
# Build the DarojaAI managed payload asset from this checkout (CI and local use the same steps).
# Mirrors the upstream CLI's git install (paperclipai 2026.1117.0 installGitPayload).
# Usage: .daroja/build-payload.sh <stamp e.g. 2026.1202.0+daroja.1> <out-dir>
set -euo pipefail
STAMP=$1; OUT=$(realpath -m "$2")
[[ "$STAMP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\+daroja\.[1-9][0-9]*$ ]] || { echo "bad stamp $STAMP" >&2; exit 2; }
ROOT=$(git rev-parse --show-toplevel); WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
git -C "$ROOT" archive --format=tar HEAD | tar -x -C "$WORK"
cd "$WORK"; unset NODE_ENV
jq --arg v "$STAMP" '.version=$v' cli/package.json > cli/package.json.n && mv cli/package.json.n cli/package.json
corepack pnpm install --frozen-lockfile
bash scripts/build-npm.sh --skip-checks --skip-typecheck
corepack pnpm -r --filter '@paperclipai/server...' --if-present run build
mkdir -p "$WORK/.tgz"; node "$ROOT/.daroja/pack-payload.mjs" "$WORK" "$WORK/.tgz"
mapfile -t TGZ < "$WORK/.tgz/order.txt"
npm install --prefix "$WORK/.payload" "${TGZ[@]}" --no-audit --no-fund
v=$(node "$WORK/.payload/node_modules/paperclipai/dist/index.js" --version | awk 'NR==1{print $1}')
[ "$v" = "$STAMP" ] || { echo "payload --version=$v, expected $STAMP" >&2; exit 1; }
mkdir -p "$OUT"; A="$OUT/paperclip-${STAMP%%+*}-${STAMP#*+}-linux-x64.tar.gz"
( umask 022; tar -C "$WORK/.payload" --owner=0 --group=0 --numeric-owner --sort=name \
    --mtime="@$(git -C "$ROOT" log -1 --format=%ct)" -czf "$A" . )
( cd "$OUT" && sha256sum "$(basename "$A")" > "$(basename "$A").sha256" )
echo "asset=$A bytes=$(stat -c %s "$A") sha256=$(cut -d' ' -f1 "$A.sha256")"
