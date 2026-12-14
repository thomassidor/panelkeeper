#!/usr/bin/env bash
# The job summary of tablet-updates.yml: the update files, and which key signed them.
# Usage: update-summary.sh <title> <dist folder>; THROWAWAY=true if the run made its own keys.
set -euo pipefail
title=${1:?usage: update-summary.sh <title> <dist folder>}
dist=${2:?usage: update-summary.sh <title> <dist folder>}
{
  echo "### $title"
  for f in "$dist"/*.pkupdate; do echo "- \`$(basename "$f")\`"; done
  echo
  if [ "${THROWAWAY:-}" = true ]; then
    echo 'Signed with keys made for this run only: no tablet or controller accepts it.'
  else
    echo "Signed with the key whose public half is \`$(pnpm --silent signing-key | sed -n 's/^ *PK_ARTIFACT_PUBLIC_KEY=//p')\`: the controller's \`PK_ARTIFACT_PUBLIC_KEY\` must say the same."
  fi
} >> "$GITHUB_STEP_SUMMARY"
