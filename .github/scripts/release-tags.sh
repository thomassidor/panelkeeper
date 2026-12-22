#!/usr/bin/env bash
# Which image tags a release gets, one per line: its own version always, <major>.<minor> only if no
# higher patch of that minor version is published, and latest only if no higher version is. So a
# 0.3.x patch after 0.4.0, or an old release run again, moves nobody back.
# Usage: release-tags.sh <version> < <the published releases' tags, one per line>
# Pre-releases (0.5.0-rc.1) only get their own tag, and don't count among the published ones.
set -euo pipefail
version=${1:?usage: release-tags.sh <version> < published tags}
number='(0|[1-9][0-9]*)'

[[ $version =~ ^$number\.$number\.$number(-[0-9A-Za-z.-]+)?$ ]] ||
  { echo "release-tags.sh: '$version' is not a version" >&2; exit 1; }
echo "$version"
case $version in *-*) exit 0 ;; esac
minor=${version%.*}

# grep finds nothing before the first release, which is no error.
published=$(sed 's/^v//' | grep -Ex "$number\.$number\.$number" || true)

# Whether no published version that starts with $1 is higher.
highest() {
  local others
  others=$(grep "^${1//./\\.}" <<< "$published" || true)
  [ "$(printf '%s\n' "$version" "$others" | sort -V | tail -n 1)" = "$version" ]
}

if highest "$minor."; then echo "$minor"; fi
if highest ''; then echo latest; fi
