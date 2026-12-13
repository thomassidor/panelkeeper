#!/usr/bin/env bash
# Sets up a tablet (or emulator) over USB with the debug app, without a factory reset.
#
#   scripts/dev-provision.sh <controller url> <enrollment token> [name]
#
# The tablet needs USB debugging on and no accounts (Settings → Accounts). Undo it with
# scripts/dev-remove.sh. Set ADB to the path of adb if it isn't on the PATH.
set -euo pipefail
# Git Bash would turn /.admin into a Windows path.
export MSYS_NO_PATHCONV=1

[ $# -ge 2 ] || { sed -n '2,8s/^# \{0,1\}//p' "$0"; exit 2; }
url=$1 token=$2 name=${3:-tablet}
for value in "$url" "$token" "$name"; do
  # These end up on the tablet's command line.
  [[ $value =~ ^[A-Za-z0-9:/._-]+$ ]] || { echo "only letters, digits and : / . _ - are allowed: $value" >&2; exit 2; }
done
adb=${ADB:-adb}
pkg=com.thomassidor.panelkeeper
apk=$(dirname "$0")/../app/build/outputs/apk/debug/app-debug.apk
[ -f "$apk" ] || { echo "no app yet; run ./gradlew assembleDebug first" >&2; exit 1; }

# From /c/… or a relative path to one that adb.exe understands.
command -v cygpath >/dev/null && apk=$(cygpath -m "$apk")
"$adb" install -r -t "$apk"
if "$adb" shell dpm list-owners | grep -q "$pkg"; then
  echo "already device owner"
else
  "$adb" shell dpm set-device-owner "$pkg/.admin.AdminReceiver"
fi
"$adb" shell am start -n "$pkg/.SetupActivity" \
  --es controllerUrl "$url" --es enrollmentToken "$token" --es name "$name"
