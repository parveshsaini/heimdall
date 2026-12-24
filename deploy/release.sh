#!/usr/bin/env bash
# Puts a commit of main live: release.sh <commit>. An older commit is how we roll back.
# If it doesn't start, the version before it comes back. Prints the commit that was live before.
set -euo pipefail
cd /srv/tomato
# Only the last line is for the caller of this script. Everything else is progress.
exec 3>&1 1>&2

commit=$1
[[ $commit =~ ^[0-9a-f]{40}$ ]] || { echo "Usage: release.sh <full commit hash>"; exit 2; }

exec 9> /run/lock/tomato-release
flock 9

# The key that GitHub deploys with can only run this script. So even a stolen key can't put
# anything live that wasn't merged.
git fetch --quiet origin
git merge-base --is-ancestor "$commit" origin/main || { echo "$commit is not on main"; exit 1; }

previous=$(git rev-parse HEAD)
git checkout --quiet --detach "$commit"
if ! deploy/start.sh; then
  echo "$commit doesn't start. Going back to $previous"
  git checkout --quiet --detach "$previous"
  deploy/start.sh
  exit 1
fi

echo "$commit is live"
echo "$previous" >&3
