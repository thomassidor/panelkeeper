# Sourced by test-vm.sh --update once the VM is installed and online: sends it updates, good and
# bad, through the controller. Uses test-vm.sh's variables and functions.
# shellcheck shell=bash disable=SC2154

# make_package VERSION KIND: a signed update made from the real one, as $work/VERSION.pkupdate.
make_package() {
  local version=$1 kind=$2 dir=$work/package built
  rm -rf "$dir" && mkdir "$dir"
  tar -xzf "$tarball" -C "$dir"
  built=$(cat "$dir/VERSION")
  echo "$version" >"$dir/VERSION"
  sed -i "s/$built/$version/g" "$dir/agent.mjs"
  # System files: one that the VM has, and one that it doesn't.
  cp "$work/update-key.pem" "$dir/rootfs/opt/panelkeeper/update-key.pem"
  echo "$version" >"$dir/rootfs/etc/panelkeeper-test"
  sed -i "1s/{/{ \"HomepageLocation\": \"http:\/\/$version.example\",/" \
    "$dir/rootfs/etc/opt/chrome/policies/managed/panelkeeper.json"
  case $kind in
    good) ;;
    crashes) echo 'process.exit(1)' >"$dir/agent.mjs" ;;
    silent) echo 'setInterval(() => {}, 1000)' >"$dir/agent.mjs" ;;
    no-kiosk) printf '#!/bin/sh\nexit 1\n' >"$dir/rootfs/opt/panelkeeper/bin/kiosk" ;;
  esac
  # Everything the real one has: agent, Node, person detection (model, node_modules), system files.
  # shellcheck disable=SC2046 # the names have no spaces
  tar -czf "$work/package.tar.gz" -C "$dir" $(ls "$dir")
  (cd "$repo" && PK_SIGNING_KEY=$work/update-signing.key "$node" --conditions=panelkeeper-source \
    agent-linux/scripts/release.ts --artifact "$work/package.tar.gz" --version "$version" \
    --out "$work/$version.pkupdate") >/dev/null
}

field() { python3 -c "import json,sys; print(json.load(sys.stdin)$1)"; }

# start_update VERSION KIND: uploads and deploys it; sets $deployment.
start_update() {
  local artifact
  make_package "$1" "$2"
  artifact=$(curl -fsS -H "authorization: Bearer $api_token" -H 'content-type: application/octet-stream' \
    --data-binary @"$work/$1.pkupdate" "http://127.0.0.1:$port/api/v1/artifacts" | field '["id"]')
  deployment=$(api -X POST -d "{\"artifactId\":\"$artifact\",\"deviceIds\":[\"$online\"]}" \
    "http://127.0.0.1:$port/api/v1/deployments" | field '["deployments"][0]["id"]')
}

# deployment_status: "status error"
deployment_status() {
  api "http://127.0.0.1:$port/api/v1/deployments" | python3 -c '
import json, sys
d = next(d for d in json.load(sys.stdin)["deployments"] if d["id"] == sys.argv[1])
print(d["status"], d["error"] or "")' "$deployment"
}

# expect_status PATTERN SECONDS: waits for the deployment to end as "status error" like PATTERN.
expect_status() {
  local status=''
  for _ in $(seq "$2"); do
    status=$(deployment_status)
    # shellcheck disable=SC2053 # a pattern on purpose
    [[ $status == $1 ]] && return
    sleep 1
  done
  die "deployment is '$status', expected '$1'"
}

# expect_version VERSION: the tablet is online, entirely on this version, and shows its page.
expect_version() {
  local version=$1 got
  for _ in $(seq 60); do
    api "http://127.0.0.1:$port/api/v1/devices/$online" >"$work/device.json"
    got=$(field '["agentVersion"]' <"$work/device.json")
    [ "$got" = "$version" ] && [ "$(field '["online"]' <"$work/device.json")" = True ] && break
    sleep 1
  done
  [ "$got" = "$version" ] || die "the tablet is on $got, not $version"
  # It counts as installed once it connects; the updater then still checks the kiosk. And after
  # undoing an update, it still restarts the kiosk and cleans up.
  for _ in $(seq 60); do
    vm_ssh 'test ! -e /var/lib/panelkeeper-updater/trial.json &&
      [ "$(systemctl show -P ActiveState panelkeeper-update.service)" != activating ]' && break
    sleep 1
  done
  got=$(vm_ssh 'basename "$(readlink /opt/panelkeeper/current)"; cat /etc/panelkeeper-test;
    grep -o "http://.*\.example" /etc/opt/chrome/policies/managed/panelkeeper.json;
    test -x /opt/panelkeeper/bin/kiosk && grep -c . /opt/panelkeeper/bin/kiosk >/dev/null && echo kiosk;
    ls /var/lib/panelkeeper-updater; sudo ls /var/lib/panelkeeper | grep -c "update.tar\|request" || true' | tr '\n' ' ')
  [ "$got" = "$version $version http://$version.example kiosk result.json 0 " ] ||
    die "the tablet is not entirely on $version: $got"
  for _ in $(seq 24); do kiosk_ok && break; sleep 5; done
  kiosk_ok || die "the kiosk doesn't show its page on $version"
}

power_ok() { vm_ssh 'systemctl is-active -q panelkeeper-power && systemctl is-enabled -q panelkeeper-power'; }

boot_vm() {
  qemu -serial file:"$work/boot-serial.log" &
  pids+=($!)
}
wait_ssh() { for _ in $(seq 60); do vm_ssh true 2>/dev/null && return; sleep 2; done; die "no SSH to the VM"; }
wait_vm_off() {
  for _ in $(seq 60); do (exec 3<>/dev/tcp/127.0.0.1/2222) 2>/dev/null || return 0; sleep 1; done
  die "the VM didn't turn off"
}

test_updates() {
  wait_ssh
  # The VM trusts this test's key instead of the real one.
  vm_ssh 'sudo tee /opt/panelkeeper/update-key.pem >/dev/null' <"$work/update-key.pem"

  # As on a tablet installed before power saving existed.
  vm_ssh 'sudo systemctl disable -q --now panelkeeper-power.service &&
    sudo rm /etc/systemd/system/panelkeeper-power.service /opt/panelkeeper/lib/power.py &&
    sudo sed -i /panelkeeper-power/d /etc/systemd/system/panelkeeper-agent.service &&
    sudo systemctl daemon-reload && ! systemctl is-active -q panelkeeper-power'

  say "update 1: a good one"
  start_update 9.1-good good
  expect_status 'done*' 180
  expect_version 9.1-good
  power_ok || die "the update didn't start power saving"
  vm_ssh 'ls -l /opt/panelkeeper/releases /etc/panelkeeper-test; systemctl is-active panelkeeper-update.path panelkeeper-kiosk'

  say "update 2: the agent crashes"
  start_update 9.2-crashes crashes
  expect_status "failed it didn't connect*" 240
  expect_version 9.1-good

  say "update 3: the kiosk doesn't start"
  start_update 9.3-no-kiosk no-kiosk
  expect_status 'failed the kiosk*' 240
  expect_version 9.1-good

  say "update 4: power cut while trying an agent that never connects"
  start_update 9.4-silent silent
  for _ in $(seq 120); do
    [ "$(vm_ssh 'readlink /opt/panelkeeper/current' 2>/dev/null)" = releases/9.4-silent ] && break
    sleep 1
  done
  [ "$(vm_ssh 'readlink /opt/panelkeeper/current')" = releases/9.4-silent ] || die "9.4-silent never started"
  sleep 5
  qmp quit
  wait_vm_off
  sleep 3
  boot_vm
  expect_status 'failed the tablet restarted*' 240
  wait_ssh
  expect_version 9.1-good
  # systemd breaks a cycle by not starting something, e.g. what notices updates.
  vm_ssh '! sudo journalctl -q -b -t systemd --no-pager -g "ordering cycle" | grep .' || die "the boot order has a cycle"

  say "update 5: while the tablet is off"
  vm_ssh 'sudo systemd-run -q --on-active=1 systemctl poweroff'
  wait_vm_off
  sleep 8
  start_update 9.5-good good
  [[ $(deployment_status) == pending* ]] || die "not waiting for the tablet: $(deployment_status)"
  boot_vm
  expect_status 'done*' 300
  wait_ssh
  expect_version 9.5-good
  power_ok || die "power saving doesn't run after a restart"
  say "what the updater logged"
  vm_ssh 'sudo journalctl -b -u panelkeeper-update --no-pager -o cat | tail -n 20'
}
