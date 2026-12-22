#!/usr/bin/env bash
# The promotion flow of ADR-0008 (docs/adr/0008-develop-release-branches.md):
# feature -> develop -> release -> main. A pull request to release comes from
# develop, and one to main comes from release; both also take a hotfix/* branch,
# the urgent fix born from the last release's tag. Any other base takes work
# branches and is not judged here.
#
# Run by the CI job «Branch flow» on every pull request, with the refs of the
# event passed through `env:` (never interpolated into the shell line: a branch
# name is written by whoever opens the pull request). The head repository is
# compared too, so a fork's branch that is merely named develop, release or
# hotfix/* does not pass.
#
# NOTE(MNE-001-964): the script judges the name of a hotfix/* branch, not where
# it was born nor whether it carries only the fix; that is the review's to see.
#
#   BASE_REF  HEAD_REF  BASE_REPO  HEAD_REPO   from github.event.pull_request
#
# Exit 0 allowed, 1 refused, 2 not a pull_request event.

set -u

ADR="ADR-0008 (docs/adr/0008-develop-release-branches.md)"

if [ -z "${BASE_REF:-}" ] || [ -z "${HEAD_REF:-}" ]; then
  echo "branch-flow: BASE_REF and HEAD_REF are empty; this check reads a pull_request event" >&2
  exit 2
fi

case "$BASE_REF" in
  release) expected="develop" ;;
  main) expected="release" ;;
  *)
    echo "branch-flow: a pull request to $BASE_REF is not a promotion; nothing to judge"
    exit 0
    ;;
esac

case "$HEAD_REF" in
  "$expected" | hotfix/?*) ;;
  *)
    echo "branch-flow: refused. By $ADR a pull request to $BASE_REF comes from $expected or from hotfix/*; this one comes from $HEAD_REF." >&2
    echo "Work branches go to develop; release is cut from develop, and main receives release or an urgent fix born from the last tag." >&2
    exit 1
    ;;
esac

if [ "${HEAD_REPO:-}" != "${BASE_REPO:-}" ]; then
  echo "branch-flow: refused. By $ADR a pull request to $BASE_REF comes from $expected or hotfix/* of this repository (${BASE_REPO:-unknown}); this one comes from $HEAD_REF of ${HEAD_REPO:-unknown}." >&2
  exit 1
fi

echo "branch-flow: $HEAD_REF -> $BASE_REF follows $ADR"
