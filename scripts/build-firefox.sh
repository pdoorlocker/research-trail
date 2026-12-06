#!/usr/bin/env bash
# Build (and optionally sign) the Firefox add-on from extension/.
#
#   scripts/build-firefox.sh          lint, then build an unsigned .xpi
#   scripts/build-firefox.sh lint     lint only
#   scripts/build-firefox.sh sign     lint, then sign through addons.mozilla.org
#                                     (unlisted: private, not on the add-ons site)
#
# Output goes to dist/firefox/ at the repo root (gitignored), never into extension/.
#
# Signing reads your AMO API credentials from the environment, the names web-ext
# itself uses. Create them at https://addons.mozilla.org/developers/addon/api/key/
#   export WEB_EXT_API_KEY='user:12345:678'
#   export WEB_EXT_API_SECRET='...'
# This script never prints, stores or writes them anywhere.
set -euo pipefail

WEB_EXT_VERSION="10.8.0"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# EXTENSION_DIR overrides the source folder (e.g. to test a scratch copy).
SRC="${EXTENSION_DIR:-$ROOT/extension}"
OUT="$ROOT/dist/firefox"
MODE="${1:-build}"

web_ext() {
  npx --yes "web-ext@$WEB_EXT_VERSION" "$@"
}

# Files in extension/ that Firefox doesn't need. The worktree's .DS_Store and
# test output must not end up in the package.
IGNORE=(--ignore-files "**/.DS_Store" "**/*.generated.html")

lint() {
  echo "== web-ext lint ($SRC)"
  web_ext lint --source-dir "$SRC" "${IGNORE[@]}" --warnings-as-errors=false
}

case "$MODE" in
  lint)
    lint
    ;;
  build)
    lint
    mkdir -p "$OUT"
    echo "== web-ext build -> $OUT"
    web_ext build --source-dir "$SRC" --artifacts-dir "$OUT" \
      --filename "research-trail-{version}.xpi" --overwrite-dest "${IGNORE[@]}"
    ls -l "$OUT"/*.xpi
    echo "Unsigned build. Firefox release only keeps signed add-ons: run '$0 sign' for an installable .xpi,"
    echo "or load extension/manifest.json from about:debugging for a temporary test."
    ;;
  sign)
    if [[ -z "${WEB_EXT_API_KEY:-}" || -z "${WEB_EXT_API_SECRET:-}" ]]; then
      echo "Set WEB_EXT_API_KEY and WEB_EXT_API_SECRET (your addons.mozilla.org API credentials) first:" >&2
      echo "  https://addons.mozilla.org/developers/addon/api/key/" >&2
      exit 2
    fi
    lint
    mkdir -p "$OUT"
    echo "== web-ext sign --channel=unlisted -> $OUT"
    # web-ext picks the credentials up from the environment itself, so they
    # never appear on a command line or in `ps`.
    web_ext sign --channel=unlisted --source-dir "$SRC" --artifacts-dir "$OUT" "${IGNORE[@]}"
    ls -l "$OUT"
    echo "Signed .xpi is in $OUT. In Firefox: about:addons > gear > Install Add-on From File."
    ;;
  -h|--help|help)
    sed -n '2,15p' "$0"
    ;;
  *)
    echo "Unknown mode '$MODE' (use: build, lint, sign)" >&2
    exit 2
    ;;
esac
