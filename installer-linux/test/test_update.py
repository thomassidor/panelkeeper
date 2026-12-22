"""Tests for the tablet's updater (rootfs/opt/panelkeeper/lib/update.py), on a made-up tablet.

The real thing, on a real system, is tested by test-vm.sh --update.
"""

import base64
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

ROOTFS = Path(__file__).resolve().parent.parent / "rootfs"
SCRIPT = ROOTFS / "opt/panelkeeper/lib/update.py"
spec = importlib.util.spec_from_file_location("update", SCRIPT)
update = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(update)
update.log = lambda message: None

POLICY = "etc/opt/chrome/policies/managed/panelkeeper.json"
EXTRA = "etc/systemd/system/panelkeeper-extra.service"


class FakeSystem(update.System):
    """systemd on a made-up tablet: restarting the agent "connects" it, unless told otherwise."""

    def __init__(self, root):
        self.root = root
        self.calls = []
        self.broken = set()  # versions whose agent never connects
        self.no_kiosk = set()  # versions whose kiosk keeps crashing
        self.power_cut = False
        self.off = set()  # units that are neither enabled nor running
        self.now = 0.0
        self.free = 10**12

    def version(self):
        return (self.root / "opt/panelkeeper/current/VERSION").read_text().strip()

    def systemctl(self, *args):
        self.calls.append(" ".join(args))
        if args[0] in ("is-enabled", "is-active"):
            return args[-1] not in self.off
        if args == ("restart", update.AGENT):
            if self.power_cut:
                raise KeyboardInterrupt
            if self.version() not in self.broken:
                running = self.root / "var/lib/panelkeeper/running.json"
                running.write_text(json.dumps({"version": self.version()}))
        return True

    def restarts(self, unit):
        kiosk_broken = self.version() in self.no_kiosk and self.now >= 2
        return 3 if unit == update.KIOSK and kiosk_broken else 0

    def reload_udev(self):
        self.calls.append("udev")

    def free_bytes(self, path):
        return self.free

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class Tablet(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.keys = tempfile.TemporaryDirectory()
        keys = Path(cls.keys.name)
        for name in ("good", "other"):
            subprocess.run(
                ["openssl", "genpkey", "-algorithm", "ed25519", "-out", keys / name], check=True
            )
            subprocess.run(
                ["openssl", "pkey", "-in", keys / name, "-pubout", "-out", keys / f"{name}.pub"],
                check=True,
            )

    @classmethod
    def tearDownClass(cls):
        cls.keys.cleanup()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "tablet"
        self.work = Path(tmp.name) / "work"
        self.agent = self.root / "var/lib/panelkeeper"
        self.agent.mkdir(parents=True)
        self.work.mkdir()
        self.opt = self.root / "opt/panelkeeper"
        # Version 1.0 is installed.
        release = self.opt / "releases/1.0"
        for name, text in {
            "VERSION": "1.0\n", "agent.mjs": "old", "node": "node",
            f"rootfs/{POLICY}": "old policy", "rootfs/etc/gone": "old only",
        }.items():
            (release / name).parent.mkdir(parents=True, exist_ok=True)
            (release / name).write_text(text)
        (self.opt / "current").symlink_to(release)  # absolute, as the installer makes it
        (self.opt / "update-key.pem").write_text((Path(self.keys.name) / "good.pub").read_text())
        for rel in (POLICY, "etc/gone"):
            (self.root / rel).parent.mkdir(parents=True, exist_ok=True)
            (self.root / rel).write_text((release / "rootfs" / rel).read_text())
        self.system = FakeSystem(self.root)
        self.updater = update.Updater(self.root, self.system)

    # -------------------------------------------------------------- helpers

    def package(self, version="2.0", files=None, key="good", add=None):
        """Puts a signed package and its request where the agent would."""
        contents = {
            "VERSION": f"{version}\n", "agent.mjs": "new", "node": "#!node",
            f"rootfs/{POLICY}": "new policy", f"rootfs/{EXTRA}": "[Service]\n",
            "rootfs/opt/panelkeeper/bin/tool": "#!/bin/sh\n",
            # As the build puts it in every release: the key the package is signed with.
            f"rootfs/{update.KEY}": (Path(self.keys.name) / "good.pub").read_text(),
        }
        contents.update(files or {})
        src = self.work / f"src-{version}"
        for name, text in contents.items():
            if text is not None:
                (src / name).parent.mkdir(parents=True, exist_ok=True)
                (src / name).write_text(text)
        target = self.agent / "update.tar.gz"
        with tarfile.open(target, "w:gz") as tar:
            for child in sorted(src.iterdir()):
                tar.add(child, arcname=child.name)
            if add:
                add(tar)
        digest = hashlib.sha256(target.read_bytes()).digest()
        (self.work / "digest").write_bytes(digest)
        subprocess.run(
            ["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", Path(self.keys.name) / key,
             "-in", self.work / "digest", "-out", self.work / "sig"],
            check=True,
        )
        self.request(version, digest.hex(), (self.work / "sig").read_bytes())
        return target

    def request(self, version, sha256, signature):
        (self.agent / "update-request.json").write_text(json.dumps({
            "version": version, "sha256": sha256,
            "signature": base64.b64encode(signature).decode(),
        }))

    def text(self, rel):
        return (self.root / rel).read_text()

    def result(self):
        return json.loads(self.text("var/lib/panelkeeper-updater/result.json"))

    def assert_untouched(self, error=None):
        """Still entirely on 1.0, with nothing left behind."""
        self.assertEqual(self.system.version(), "1.0")
        self.assertEqual(self.text(POLICY), "old policy")
        self.assertEqual(self.text("etc/gone"), "old only")
        self.assertFalse((self.root / EXTRA).exists())
        self.assertFalse((self.opt / "bin/tool").exists())
        self.assertEqual([p.name for p in (self.opt / "releases").iterdir()], ["1.0"])
        self.assertEqual(sorted(os.listdir(self.updater.own)), ["result.json"])
        self.assertEqual(
            [n for n in os.listdir(self.agent) if n != "running.json"], []
        )
        if error:
            self.assertFalse(self.result()["ok"])
            self.assertIn(error, self.result()["error"])


class Installing(Tablet):
    def test_installs_the_release_and_its_system_files(self):
        self.package()
        self.assertTrue(self.updater.apply())
        self.assertEqual(self.system.version(), "2.0")
        self.assertEqual(self.text("opt/panelkeeper/current/agent.mjs"), "new")
        self.assertEqual(self.text(POLICY), "new policy")
        self.assertTrue((self.root / EXTRA).exists())
        self.assertFalse((self.root / "etc/gone").exists())  # the new release no longer has it
        self.assertEqual(
            {k: v for k, v in self.result().items() if k != "id"},
            {"version": "2.0", "ok": True, "error": None},
        )
        self.assertEqual(sorted(os.listdir(self.updater.own)), ["result.json"])
        self.assertEqual(os.listdir(self.agent), ["running.json"])

    def test_sets_the_modes_a_windows_build_lost(self):
        self.package()
        self.updater.apply()
        mode = lambda rel: (self.root / rel).stat().st_mode & 0o777  # noqa: E731
        self.assertEqual(mode("opt/panelkeeper/current/node"), 0o755)
        self.assertEqual(mode("opt/panelkeeper/bin/tool"), 0o755)
        self.assertEqual(mode(POLICY), 0o644)

    def test_reloads_and_enables_before_restarting(self):
        self.package()
        self.updater.apply()
        calls = [c for c in self.system.calls if not c.startswith("is-active")]
        self.assertEqual(calls, [
            "daemon-reload", "enable panelkeeper-extra.service",
            f"restart {update.AGENT}", f"restart {update.KIOSK}",
        ])

    def test_leaves_the_kiosk_alone_if_no_system_file_changed(self):
        self.package(files={
            f"rootfs/{POLICY}": "old policy", "rootfs/etc/gone": "old only",
            f"rootfs/{EXTRA}": None, "rootfs/opt/panelkeeper/bin/tool": None,
        })
        # Same files, but the installer leaves what it copies with the same modes.
        for rel in (POLICY, "etc/gone"):
            (self.root / rel).chmod(0o644)
        self.assertTrue(self.updater.apply())
        self.assertNotIn(f"restart {update.KIOSK}", self.system.calls)

    def test_applies_new_power_settings_right_away(self):
        self.package(files={"rootfs/opt/panelkeeper/lib/power.py": "#!/usr/bin/python3\n"})
        self.updater.apply()
        self.assertIn(f"try-restart {update.POWER}", self.system.calls)

    def test_keeps_the_previous_release_only(self):
        for version in ("2.0", "3.0"):
            self.package(version)
            self.assertTrue(self.updater.apply())
        names = sorted(p.name for p in (self.opt / "releases").iterdir())
        self.assertEqual(names, ["2.0", "3.0"])

    def test_can_go_to_an_older_version_on_purpose(self):
        self.package("2.0")
        self.updater.apply()
        self.package("0.9")
        self.assertTrue(self.updater.apply())
        self.assertEqual(self.system.version(), "0.9")

    def test_keeps_an_update_downloaded_while_the_last_one_settles(self):
        self.package("2.0")
        settle = self.system.sleep

        def download_next(seconds):
            settle(seconds)
            if self.system.version() == "2.0" and not (self.agent / "update.tar.gz").exists():
                self.package("3.0")

        self.system.sleep = download_next
        self.assertTrue(self.updater.apply())
        self.system.sleep = settle
        self.assertTrue(self.updater.apply())
        self.assertEqual(self.system.version(), "3.0")
        self.assertEqual([n for n in os.listdir(self.agent) if n != "running.json"], [])

    def test_does_nothing_without_a_request(self):
        self.assertFalse(self.updater.apply())
        self.assertEqual(self.system.calls, [])

    def test_the_updater_shipped_in_this_repo_passes_its_own_check(self):
        self.package(files={"rootfs/opt/panelkeeper/lib/update.py": SCRIPT.read_text()})
        self.assertTrue(self.updater.apply())


class Refusing(Tablet):
    def refuse(self, error):
        self.assertFalse(self.updater.apply())
        self.assert_untouched(error)
        self.assertNotIn(f"restart {update.AGENT}", self.system.calls)

    def test_another_key(self):
        self.package(key="other")
        self.refuse("signature")

    def test_a_changed_package(self):
        target = self.package()
        with open(target, "ab") as f:
            f.write(b"!")
        self.refuse("damaged")

    def test_a_changed_package_with_a_matching_hash(self):
        target = self.package()
        signature = (self.work / "sig").read_bytes()
        target.write_bytes(target.read_bytes() + b"!")
        self.request("2.0", hashlib.sha256(target.read_bytes()).hexdigest(), signature)
        self.refuse("signature")

    def test_a_signature_that_is_no_signature(self):
        target = self.package()
        self.request("2.0", hashlib.sha256(target.read_bytes()).hexdigest(), b"")
        self.refuse("signature")

    def test_another_version_than_asked_for(self):
        self.package()
        request = json.loads((self.agent / "update-request.json").read_text())
        request["version"] = "9.9"
        (self.agent / "update-request.json").write_text(json.dumps(request))
        self.refuse("the update is 2.0, not 9.9")

    def test_a_version_that_is_a_path(self):
        self.package()
        self.request("../../../etc", "a" * 64, b"x")
        self.refuse("bad update request")

    def test_a_request_that_is_not_json(self):
        (self.agent / "update-request.json").write_text("{")
        self.refuse("bad update request")

    def test_a_link_in_place_of_the_package(self):
        target = self.package()
        target.rename(self.work / "elsewhere")
        target.symlink_to(self.work / "elsewhere")
        self.refuse("can't read update.tar.gz")

    def test_a_missing_package(self):
        self.package().unlink()
        self.refuse("missing")

    def test_a_package_that_writes_outside_its_directory(self):
        def add(tar):
            info = tarfile.TarInfo("../../escaped")
            tar.addfile(info)
        self.package(add=add)
        self.refuse("outside")
        self.assertFalse((self.opt / "escaped").exists())

    def test_a_package_without_an_agent(self):
        self.package(files={"agent.mjs": None})
        self.refuse("no agent.mjs")

    def test_a_package_without_an_update_key(self):
        # It would remove the tablet's key, and with it every later update.
        self.package(files={f"rootfs/{update.KEY}": None})
        self.refuse("no update key")
        self.assertTrue((self.opt / "update-key.pem").is_file())

    def test_a_package_without_system_files(self):
        # With no rootfs/ at all, every system file the tablet has would count as removed: the
        # key and the updater too.
        self.package(files={
            f"rootfs/{POLICY}": None, f"rootfs/{EXTRA}": None,
            "rootfs/opt/panelkeeper/bin/tool": None, f"rootfs/{update.KEY}": None,
        })
        self.refuse("no update key")
        self.assertTrue((self.opt / "update-key.pem").is_file())
        self.assertTrue((self.root / POLICY).is_file())

    def test_a_package_with_a_broken_updater(self):
        self.package(files={"rootfs/opt/panelkeeper/lib/update.py": "syntax error"})
        self.refuse("updater")

    def test_the_version_that_is_running(self):
        self.package("1.0")
        self.refuse("already installed")

    def test_a_full_disk(self):
        self.package()
        self.system.free = 1000
        self.refuse("space")


class GoingBack(Tablet):
    OLD_UNIT = "etc/systemd/system/panelkeeper-old.service"
    OLD_PATH = "etc/systemd/system/panelkeeper-update-old.path"

    def old_units(self):
        """1.0 has two units that 2.0 drops: a service, and one of the updater's own."""
        for rel in (self.OLD_UNIT, self.OLD_PATH):
            for top in (self.opt / "releases/1.0/rootfs", self.root):
                (top / rel).parent.mkdir(parents=True, exist_ok=True)
                (top / rel).write_text("[Unit]\n")

    def after(self, call):
        """The calls after the first one that is `call`."""
        return self.system.calls[self.system.calls.index(call) + 1:]

    def test_when_the_new_agent_does_not_connect(self):
        self.system.broken = {"2.0"}
        self.package()
        self.assertFalse(self.updater.apply())
        self.assert_untouched("didn't connect to the controller within 60 seconds")
        self.assertEqual(self.system.calls.count(f"restart {update.AGENT}"), 2)
        self.assertEqual(self.system.calls.count(f"restart {update.KIOSK}"), 2)
        self.assertIn("disable --now panelkeeper-extra.service", self.system.calls)
        self.assertLess(self.system.now, 70)

    def test_when_the_kiosk_keeps_crashing(self):
        self.system.no_kiosk = {"2.0"}
        self.package()
        self.assertFalse(self.updater.apply())
        self.assert_untouched("kiosk")

    def test_then_a_fixed_update_installs(self):
        self.system.broken = {"2.0"}
        self.package()
        self.updater.apply()
        self.system.broken = set()
        self.package()
        self.assertTrue(self.updater.apply())
        self.assertEqual(self.system.version(), "2.0")

    def test_at_boot_after_a_power_cut(self):
        self.system.power_cut = True
        self.package()
        with self.assertRaises(KeyboardInterrupt):
            self.updater.apply()
        self.assertEqual(self.system.version(), "2.0")  # half-way
        self.system.power_cut = False
        self.system.calls.clear()
        # A real power cut leaves these; here the updater still got to clean up.
        (self.agent / "update.tar.gz").touch()
        self.updater.package.touch()
        self.updater.recover()
        self.assert_untouched("restarted")
        self.assertNotIn(f"restart {update.AGENT}", self.system.calls)  # it hasn't started yet

    def test_units_the_release_dropped_are_enabled_and_started_again(self):
        self.old_units()
        self.system.broken = {"2.0"}
        self.package()
        self.assertFalse(self.updater.apply())
        self.assertEqual(self.text(self.OLD_UNIT), "[Unit]\n")
        later = self.after("disable --now panelkeeper-old.service")
        self.assertIn("disable panelkeeper-update-old.path", self.system.calls)  # never stopped
        self.assertIn("enable panelkeeper-old.service", later)
        self.assertIn("enable panelkeeper-update-old.path", later)
        self.assertIn("start --no-block panelkeeper-old.service", later)
        self.assertNotIn("start --no-block panelkeeper-update-old.path", later)
        # Before the old agent starts again.
        restarts = self.after("enable panelkeeper-old.service").count(f"restart {update.AGENT}")
        self.assertEqual(restarts, 1)

    def test_dropped_units_that_were_off_stay_off(self):
        self.old_units()
        self.system.off = {"panelkeeper-old.service"}
        self.system.broken = {"2.0"}
        self.package()
        self.assertFalse(self.updater.apply())
        later = self.after("disable --now panelkeeper-old.service")
        self.assertNotIn("enable panelkeeper-old.service", later)
        self.assertNotIn("start --no-block panelkeeper-old.service", later)

    def test_dropped_units_come_back_at_boot_after_a_power_cut(self):
        self.old_units()
        self.system.power_cut = True
        self.package()
        with self.assertRaises(KeyboardInterrupt):
            self.updater.apply()
        self.assertFalse((self.root / self.OLD_UNIT).exists())
        self.system.power_cut = False
        self.system.calls.clear()
        self.updater.recover()
        self.assertTrue((self.root / self.OLD_UNIT).exists())
        self.assertIn("enable panelkeeper-old.service", self.system.calls)
        # Without blocking: at boot the units start after `recover` has finished.
        self.assertIn("start --no-block panelkeeper-old.service", self.system.calls)

    def test_a_trial_from_an_older_updater_still_recovers(self):
        self.system.power_cut = True
        self.package()
        with self.assertRaises(KeyboardInterrupt):
            self.updater.apply()
        trial = json.loads(self.updater.trial_file.read_text())
        del trial["enabled"], trial["active"]
        self.updater.trial_file.write_text(json.dumps(trial))
        self.system.power_cut = False
        self.updater.recover()
        self.assertEqual(self.system.version(), "1.0")

    def test_recover_does_nothing_after_a_good_update(self):
        self.package()
        self.updater.apply()
        self.updater.recover()
        self.assertEqual(self.system.version(), "2.0")


if __name__ == "__main__":
    unittest.main()
