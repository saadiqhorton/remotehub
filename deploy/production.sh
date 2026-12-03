#!/usr/bin/env bash
set -euo pipefail

# Guard production deploys: only a clean, up-to-date `main` checkout may change the
# running stack. Anchored to this script, not the caller's $PWD, so running it by path
# from inside another repository cannot guard and deploy that repository instead.
repo_path=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && git rev-parse --show-toplevel)
cd "$repo_path"

branch_name=$(git branch --show-current)
if [[ "$branch_name" != "main" ]]; then
  printf 'Refusing production deploy from branch %s; switch to main first.\n' "${branch_name:-detached HEAD}" >&2
  exit 1
fi

if [[ -n "$(git status --porcelain)" ]]; then
  printf 'Refusing production deploy from a dirty checkout. Commit or discard the changes first.\n' >&2
  exit 1
fi

git fetch --quiet origin main
local_commit=$(git rev-parse HEAD)
remote_commit=$(git rev-parse origin/main)
if [[ "$local_commit" != "$remote_commit" ]]; then
  behind=$(git rev-list --count HEAD..origin/main)
  ahead=$(git rev-list --count origin/main..HEAD)
  # An exact-SHA test catches both directions, so name the direction: "fast-forward"
  # advice for a local commit ahead of origin loops forever.
  if ((behind > 0)); then
    printf 'Refusing production deploy: local main is %s commit(s) behind origin/main (%s). Run `git pull --ff-only origin main` first.\n' "$behind" "${remote_commit:0:12}" >&2
  else
    printf 'Refusing production deploy: local main has %s commit(s) not on origin/main (%s). Push or reset them before deploying.\n' "$ahead" "${local_commit:0:12}" >&2
  fi
  exit 1
fi

printf 'Deploying RemoteHub main at %s with Compose project remote-hub.\n' "$local_commit"
docker compose -p remote-hub up --build --detach --wait
