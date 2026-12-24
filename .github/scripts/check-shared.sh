#!/usr/bin/env bash
# Compares the code CineStream shares with AniStream against AniStream's main, and fails when it differs.
# Usage: check-shared.sh [commit]   (default: the files as checked out)
set -euo pipefail

# Files outside streamkit/ that are kept identical in both apps.
SHARED=(streamkit src/services/cloudSync.ts src/services/cloudMerge.ts supabase)

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
git clone --quiet --depth 1 "${SIBLING_REPO:-https://github.com/dhawan9898/Anistream.git}" "$TMP/sibling"

HERE=.
if [ -n "${1:-}" ]; then
  HERE="$TMP/here"
  mkdir "$HERE"
  git archive "$1" -- "${SHARED[@]}" | tar -x -C "$HERE"
fi

DIFF=""
for path in "${SHARED[@]}"; do
  DIFF+=$(diff -rq -x node_modules "$HERE/$path" "$TMP/sibling/$path" 2>&1 | sed "s#$TMP/sibling#AniStream#g; s#$TMP/here#CineStream#g" || true)$'\n'
done
DIFF=$(sed '/^$/d' <<<"$DIFF")

if [ -n "$DIFF" ]; then
  echo "$DIFF"
  echo "::error title=Shared code differs from AniStream::Bring both apps to the same version, so each gets the other's fixes: $(tr '\n' ';' <<<"$DIFF")"
  exit 1
fi
echo "The shared code is identical in both apps."
