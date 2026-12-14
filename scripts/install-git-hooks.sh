#!/bin/sh
# Installs the repository's git hooks into .git/hooks.
#
#   sh scripts/install-git-hooks.sh
#
# .git/hooks is not versioned, so this must be run once per clone. The hooks
# themselves live in scripts/git-hooks/ so they are reviewable and reproducible.

set -eu

REPO_ROOT=$(git rev-parse --show-toplevel)
SRC="$REPO_ROOT/scripts/git-hooks"
DST="$REPO_ROOT/.git/hooks"

if [ ! -d "$SRC" ]; then
  echo "error: $SRC not found" >&2
  exit 1
fi

mkdir -p "$DST"

for hook in "$SRC"/*; do
  [ -f "$hook" ] || continue
  name=$(basename "$hook")
  cp "$hook" "$DST/$name"
  chmod +x "$DST/$name"
  echo "installed: .git/hooks/$name"
done

echo
echo "Done. Every commit now pushes the current branch to its upstream."
echo "Push activity is logged to .git/autopush.log"
echo "To disable: rm .git/hooks/post-commit"
