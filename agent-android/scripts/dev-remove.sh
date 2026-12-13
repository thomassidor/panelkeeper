#!/usr/bin/env bash
# Takes the debug app off a tablet again (see dev-provision.sh). Android doesn't allow this for
# the release app: a tablet set up by QR code needs a factory reset instead.
set -euo pipefail
export MSYS_NO_PATHCONV=1
adb=${ADB:-adb}
pkg=com.thomassidor.panelkeeper
"$adb" shell dpm remove-active-admin "$pkg/.admin.AdminReceiver"
"$adb" uninstall "$pkg"
