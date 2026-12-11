#!/bin/bash
# Build the DarojaAI managed payload asset from this checkout (CI and local use the same steps).
# Mirrors the upstream CLI's git install (paperclipai 2026.1117.0 installGitPayload), with every
# third-party dependency pinned by a committed lockfile (DAR-1077).
# Usage: .daroja/build-payload.sh [--relock] <stamp e.g. 2026.1202.0+daroja.1> <out-dir>
#   --relock  maintainer step after a dependency change: resolve fresh lockfiles, write them to
#             <out-dir>/locks/ (copy them into .daroja/locks/ and commit), then build with them;
#             review <out-dir>/relock-review/ (added lock entries, scripts diff) first.
set -euo pipefail
RELOCK=0; if [ "${1:-}" = --relock ]; then RELOCK=1; shift; fi
STAMP=$1; OUT=$(realpath -m "$2")
[[ "$STAMP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\+daroja\.[1-9][0-9]*$ ]] || { echo "bad stamp $STAMP" >&2; exit 2; }
ROOT=$(git rev-parse --show-toplevel); WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
LOCKS="$ROOT/.daroja/locks"
# Packages whose install scripts run in the payload; every other dependency's lifecycle scripts
# are skipped (npm ci --ignore-scripts). Both are deterministic: embedded-postgres hydrates its
# binary symlinks; the server materializes its pinned copilot assets. Not built, unlike the
# npm-mode installer's allowScripts: ssh2 and cpu-features (node-gyp output differs per build
# path, DAR-1077; both optional, ssh2 falls back to node:crypto) and opencode-ai (denied there
# too). --relock diffs this against a full-scripts install.
PAYLOAD_SCRIPTS=(@embedded-postgres/linux-x64 @paperclipai/server)
git -C "$ROOT" archive --format=tar HEAD | tar -x -C "$WORK"
# The archive has no .git, so server/scripts/write-build-stamp.mjs needs the commit from the
# environment (DAR-867 B1). In CI this is the tagged commit (GITHUB_SHA == HEAD of the checkout).
PAPERCLIP_BUILD_COMMIT=$(git -C "$ROOT" rev-parse HEAD); export PAPERCLIP_BUILD_COMMIT
# Reproducible native code: no build paths in the Rust daemon (paperclip-runnerd).
export RUSTFLAGS="--remap-path-prefix=$WORK=/build --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
if [ "$RELOCK" = 1 ]; then
  rm -rf "$OUT/locks" "$OUT/relock-review" "$OUT/relock-tgz"; export PAPERCLIP_BUNDLED_LOCK_OUT="$OUT/locks/bundled"
else
  # Bundled dependency closures (server, db, adapter-utils) install with npm ci from these locks.
  mkdir -p "$WORK/.chk"
  for l in "$LOCKS"/bundled/*.package-lock.json; do
    cp "$l" "$WORK/.chk/l.json"; node "$ROOT/.daroja/payload-lock.mjs" check "$WORK/.chk/l.json" /nonexistent
  done
  export PAPERCLIP_BUNDLED_LOCK_DIR="$LOCKS/bundled"
fi
cd "$WORK"; unset NODE_ENV
# Stamp the CLI and the server: a packaged server reports its own package.json version
# (/api/health, plugin minimumHostVersion), so it must carry the release stamp, not 0.3.1.
for pj in cli/package.json server/package.json; do
  jq --arg v "$STAMP" '.version=$v' "$pj" > "$pj.n" && mv "$pj.n" "$pj"
done
# No dependency install scripts in the workspace: the build runs its own steps explicitly.
corepack pnpm install --frozen-lockfile --ignore-scripts
bash scripts/build-npm.sh --skip-checks --skip-typecheck
corepack pnpm -r --filter '@paperclipai/server...' --if-present run build
# As upstream scripts/release.sh step 2 does before packing (v2026.1202.0, lines 320-324): the
# server tarball carries the built UI (server/ui-dist) and the bundled skills, and the
# claude-local and codex-local adapters carry the skills. The CLI's installGitPayload skips this,
# so the server's bundled staging cannot find ui-dist (DAR-1077 smoke run).
bash scripts/prepare-server-ui-dist.sh
for d in server packages/adapters/claude-local packages/adapters/codex-local; do
  rm -rf "$d/skills"; cp -r skills "$d/skills"
done
mkdir -p "$WORK/.tgz"; node "$ROOT/.daroja/pack-payload.mjs" "$WORK" "$WORK/.tgz"
P="$WORK/.payload"; mkdir -p "$P"; cp "$WORK/.tgz/package.json" "$P/package.json"
if [ "$RELOCK" = 1 ]; then
  ( cd "$P" && npm install --package-lock-only --ignore-scripts --no-audit --no-fund )
  cp "$P/package-lock.json" "$WORK/lock.pass1"
  # A first pass records each bundled tree as the tarball holds it (only this platform's optional
  # packages), but npm ci's sync check expects every optional platform package of a bundled
  # dependency (e.g. @openclaw/fs-safe-*). Repeat until the lock is stable; npm ci then skips the
  # other-platform entries. The added entries are listed for review.
  for pass in 2 3 4; do
    cp "$P/package-lock.json" "$WORK/lock.prev"
    ( cd "$P" && npm install --package-lock-only --ignore-scripts --no-audit --no-fund )
    cmp -s "$P/package-lock.json" "$WORK/lock.prev" && break
    [ "$pass" != 4 ] || { echo "payload lock not stable after 4 passes" >&2; exit 1; }
  done
  mkdir -p "$OUT/locks" "$OUT/relock-review"
  diff <(jq -r '.packages|keys[]' "$WORK/lock.pass1") <(jq -r '.packages|keys[]' "$P/package-lock.json") \
    > "$OUT/relock-review/relock-added.txt" || true
  node "$ROOT/.daroja/payload-lock.mjs" strip "$P/package-lock.json"
  mkdir -p "$OUT/relock-tgz"; cp "$WORK/.tgz"/*.tgz "$WORK/.tgz/package.json" "$OUT/relock-tgz/"
  cp "$P/package.json" "$OUT/locks/payload-package.json"
  cp "$P/package-lock.json" "$OUT/locks/payload-package-lock.json"
else
  cmp -s "$P/package.json" "$LOCKS/payload-package.json" \
    || { echo "payload package set changed; run --relock" >&2; diff "$LOCKS/payload-package.json" "$P/package.json" >&2; exit 1; }
  cp "$LOCKS/payload-package-lock.json" "$P/package-lock.json"
fi
node "$ROOT/.daroja/payload-lock.mjs" check "$P/package-lock.json" "$WORK/.tgz"
( cd "$P" && npm ci --ignore-scripts --no-audit --no-fund && npm rebuild "${PAYLOAD_SCRIPTS[@]}" )
if [ "$RELOCK" = 1 ]; then
  # Reference: the same lock with every install script enabled. Any file difference means
  # PAYLOAD_SCRIPTS is incomplete (or a script is not deterministic).
  R="$WORK/.ref"; mkdir -p "$R"; cp "$P/package.json" "$P/package-lock.json" "$R/"
  ( cd "$R" && npm ci --no-audit --no-fund ) > "$OUT/relock-review/ref-install.log" 2>&1
  diff -r --no-dereference "$R/node_modules" "$P/node_modules" > "$OUT/relock-review/scripts-diff.txt" 2>&1 \
    && echo "scripts-diff: none" || echo "scripts-diff: see $OUT/relock-review/scripts-diff.txt" >&2
  rm -rf "$R"
fi
v=$(node "$P/node_modules/paperclipai/dist/index.js" --version | awk 'NR==1{print $1}')
[ "$v" = "$STAMP" ] || { echo "payload --version=$v, expected $STAMP" >&2; exit 1; }
SRV="$P/node_modules/@paperclipai/server"
jq -e --arg c "$PAPERCLIP_BUILD_COMMIT" '.commit|test("^[0-9a-f]{40}$") and .==$c' "$SRV/dist/build-info.json" >/dev/null \
  || { echo "server build-info.json commit missing or not $PAPERCLIP_BUILD_COMMIT" >&2; exit 1; }
sv=$(jq -r .version "$SRV/package.json")
[ "$sv" = "$STAMP" ] || { echo "payload server version=$sv, expected $STAMP" >&2; exit 1; }
mkdir -p "$OUT"; A="$OUT/paperclip-${STAMP%%+*}-${STAMP#*+}-linux-x64.tar.gz"
# gzip -n: no name or timestamp in the gzip header.
( umask 022; tar -C "$P" --owner=0 --group=0 --numeric-owner --sort=name \
    --mtime="@$(git -C "$ROOT" log -1 --format=%ct)" -cf - . | gzip -n > "$A" )
( cd "$OUT" && sha256sum "$(basename "$A")" > "$(basename "$A").sha256" )
echo "asset=$A bytes=$(stat -c %s "$A") sha256=$(cut -d' ' -f1 "$A.sha256")"
