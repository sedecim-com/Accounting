#!/usr/bin/env bash
# Non-destructive Firebase Hosting config selector.
#
# Resolves which Firebase config file to pass to `firebase deploy --config`
# without ever overwriting `firebase.json` in place. Skipping a Cloud Run
# backend deploy (`deploy_backend=false`) keeps `firebase.json` intact so
# `/auth/**` and `/v1/**` rewrites stay live in production; only an explicit
# `--hosting-only true` selects `firebase.hosting-only.json`.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOSTING_ONLY="false"

while [ $# -gt 0 ]; do
  case "$1" in
    --hosting-only)
      shift
      HOSTING_ONLY="${1:-false}"
      ;;
    --hosting-only=*)
      HOSTING_ONLY="${1#--hosting-only=}"
      ;;
    *)
      echo "usage: $0 [--hosting-only true|false]" >&2
      exit 2
      ;;
  esac
  shift
done

case "$HOSTING_ONLY" in
  true)
    SELECTED="firebase.hosting-only.json"
    ;;
  false|"")
    SELECTED="firebase.json"
    ;;
  *)
    echo "invalid --hosting-only value: $HOSTING_ONLY (expected true or false)" >&2
    exit 2
    ;;
esac

TARGET_PATH="${REPO_ROOT}/${SELECTED}"
if [ ! -f "$TARGET_PATH" ]; then
  echo "missing Firebase config: $TARGET_PATH" >&2
  exit 1
fi

printf '%s\n' "$SELECTED"
