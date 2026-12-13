"""Tests for confirm-wipe.py: run with `python3 -m unittest discover -s installer-linux/test`.

Input devices are FIFOs carrying struct input_event records, so the tests need Linux (or WSL).
"""

import os
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
SCRIPT = HERE.parent / "confirm-wipe.py"
sys.path.insert(0, str(SCRIPT.parent))
confirm = __import__("confirm-wipe")

EV_SYN, EV_KEY, EV_ABS = 0, 1, 3
BTN_TOUCH, KEY_A, KEY_POWER, BTN_LEFT = 330, 30, 116, 272

AUTOINSTALL = """\
autoinstall:
  version: 1
  storage:
    layout:
      name: direct
"""


def make_disk(root, name, model, sectors, removable="0", usb=False, card_type=None):
    """A /sys/block entry; a USB disk is a link into a USB controller's part of the tree.

    card_type is what an MMC disk's device/type says: "MMC" for eMMC, "SD" for a memory card.
    """
    d = Path(root, "devices", "usb1", "1-1", name) if usb else Path(root, name)
    (d / "device").mkdir(parents=True)
    (d / "device" / "model").write_text(model + "  \n")
    if card_type:
        (d / "device" / "type").write_text(card_type + "\n")
    (d / "size").write_text(f"{sectors}\n")
    (d / "removable").write_text(removable + "\n")
    if usb:
        os.symlink(d, Path(root, name))


def event(type_, code, value):
    return struct.pack("llHHi", 0, 0, type_, code, value)


class Run:
    """Runs the script with fast timings against FIFO devices in a temp dir."""

    def __init__(self, hold=0.3, timeout=2.0, problem=None, disk=True):
        self.dir = tempfile.mkdtemp()
        self.problem = os.path.join(self.dir, "problem")
        if problem:
            Path(self.problem).write_text(problem)
        self.tty = os.path.join(self.dir, "tty")
        self.serial = os.path.join(self.dir, "serial")
        Path(self.serial).touch()
        sys_block = os.path.join(self.dir, "sys")
        os.mkdir(sys_block)
        if disk:
            make_disk(sys_block, "sda", "Internal SSD", 500118192)
        self.autoinstall = os.path.join(self.dir, "autoinstall.yaml")
        Path(self.autoinstall).write_text(AUTOINSTALL)
        self.proc = subprocess.Popen(
            [sys.executable, str(SCRIPT), "--hold", str(hold), "--timeout", str(timeout),
             "--devices", os.path.join(self.dir, "event*"), "--tty", self.tty, "--no-vt",
             "--serial", self.serial, "--sys-block", sys_block,
             "--autoinstall", self.autoinstall, "--problem", self.problem],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )

    def device(self, name="event0"):
        path = os.path.join(self.dir, name)
        os.mkfifo(path)
        # Opening for writing blocks until the script opens it for reading (it rescans every 0.2 s).
        fd = os.open(path, os.O_WRONLY)
        return fd

    def wait(self, limit=10):
        out, _ = self.proc.communicate(timeout=limit)
        return self.proc.returncode, out

    def screen(self):
        return Path(self.tty).read_text()


def opener(run, name="event0"):
    """Opens a device in the background; returns a holder whose .fd is set once the script opened it."""
    box = {}
    t = threading.Thread(target=lambda: box.__setitem__("fd", run.device(name)), daemon=True)
    t.start()
    t.join(5)
    if "fd" not in box:
        raise AssertionError("script never opened the device")
    return box["fd"]


class HoldToConfirm(unittest.TestCase):
    def test_a_touch_held_long_enough_confirms(self):
        run = Run()
        fd = opener(run)
        os.write(fd, event(EV_KEY, BTN_TOUCH, 1) + event(EV_SYN, 0, 0))
        code, out = run.wait()
        self.assertEqual(code, 0, out)
        self.assertIn("confirmed", out)

    def test_a_held_key_confirms_even_with_repeat_events(self):
        run = Run()
        fd = opener(run)
        os.write(fd, event(EV_KEY, KEY_A, 1))
        for _ in range(4):
            time.sleep(0.05)
            os.write(fd, event(EV_KEY, KEY_A, 2))
        code, out = run.wait()
        self.assertEqual(code, 0, out)

    def test_a_short_tap_is_not_enough_and_it_times_out(self):
        run = Run(hold=0.5, timeout=1.5)
        fd = opener(run)
        os.write(fd, event(EV_KEY, BTN_LEFT, 1))
        time.sleep(0.1)
        os.write(fd, event(EV_KEY, BTN_LEFT, 0))
        code, out = run.wait()
        self.assertEqual(code, 1, out)
        self.assertIn("not confirmed", out)
        self.assertIn("too early", run.screen())

    def test_the_power_button_does_not_count(self):
        run = Run(hold=0.2, timeout=1.0)
        fd = opener(run)
        os.write(fd, event(EV_KEY, KEY_POWER, 1))
        code, out = run.wait()
        self.assertEqual(code, 1, out)

    def test_touch_movement_without_a_press_does_not_count(self):
        run = Run(hold=0.2, timeout=1.0)
        fd = opener(run)
        for x in range(20):
            os.write(fd, event(EV_ABS, 0, x) + event(EV_SYN, 0, 0))
            time.sleep(0.02)
        code, out = run.wait()
        self.assertEqual(code, 1, out)

    def test_a_device_plugged_in_later_is_picked_up(self):
        run = Run(timeout=4.0)
        time.sleep(0.6)
        fd = opener(run, "event7")
        os.write(fd, event(EV_KEY, KEY_A, 1))
        code, out = run.wait()
        self.assertEqual(code, 0, out)

    def test_no_input_devices_times_out(self):
        run = Run(timeout=0.8)
        code, out = run.wait()
        self.assertEqual(code, 1, out)

    def test_it_announces_waiting_and_the_outcome_on_the_serial_port(self):
        # test-vm.sh waits for these lines before it holds a key.
        run = Run()
        fd = opener(run)
        os.write(fd, event(EV_KEY, BTN_TOUCH, 1))
        run.wait()
        serial = Path(run.serial).read_text()
        self.assertIn("panelkeeper-confirm: waiting", serial)
        self.assertIn("panelkeeper-confirm: confirmed", serial)

    def test_without_a_network_it_says_why_and_never_confirms(self):
        run = Run(hold=0.1, timeout=0.8, problem="The password for the Wi-Fi is wrong.")
        code, out = run.wait()
        self.assertEqual(code, 1, out)
        self.assertIn("The password for the Wi-Fi is wrong.", run.screen())
        self.assertIn("Nothing was erased", run.screen())
        self.assertNotIn("ERASE EVERYTHING", run.screen())

    def test_the_screen_names_the_disk_and_the_countdown(self):
        run = Run(timeout=0.8)
        run.wait()
        screen = run.screen()
        self.assertIn("ERASE", screen)
        self.assertIn("hold a finger on the screen", screen)
        self.assertIn("powers off", screen)



class DiskChoice(unittest.TestCase):
    def test_names_the_largest_disk_that_is_not_the_install_stick(self):
        with tempfile.TemporaryDirectory() as root:
            make_disk(root, "sda", "SanDisk SD6SP1M256G1012", 500118192)
            make_disk(root, "sdb", "Big Stick", 2_000_000_000)
            make_disk(root, "loop0", "", 100)
            mounts = "/dev/sdb1 /cdrom iso9660 ro 0 0\n"
            self.assertEqual(
                confirm.target_disk(root, mounts),
                ("sda", "SanDisk SD6SP1M256G1012 (256 GB, sda)"),
            )

    def test_never_picks_a_removable_or_usb_disk_however_big(self):
        with tempfile.TemporaryDirectory() as root:
            make_disk(root, "mmcblk0", "eMMC", 62_000_000)
            make_disk(root, "sdb", "Card Reader", 500_000_000, removable="1")
            make_disk(root, "sdc", "USB Backup Drive", 4_000_000_000, usb=True)
            self.assertEqual(confirm.target_disk(root, ""), ("mmcblk0", "eMMC (32 GB, mmcblk0)"))

    def test_never_picks_an_sd_card_in_a_built_in_reader(self):
        # An SD card in an SDHCI/rtsx slot: not removable as far as the kernel says, not on USB,
        # and bigger than the eMMC.
        with tempfile.TemporaryDirectory() as root:
            make_disk(root, "mmcblk0", "eMMC", 62_000_000, card_type="MMC")
            make_disk(root, "mmcblk1", "SD Card", 250_000_000, card_type="SD")
            self.assertEqual(confirm.target_disk(root, ""), ("mmcblk0", "eMMC (32 GB, mmcblk0)"))

    def test_an_sd_card_alone_is_no_internal_disk(self):
        with tempfile.TemporaryDirectory() as root:
            make_disk(root, "mmcblk1", "SD Card", 250_000_000, card_type="SD")
            self.assertIsNone(confirm.target_disk(root, ""))

    def test_a_scsi_disk_type_is_not_mistaken_for_a_card(self):
        # SATA/SCSI disks have a numeric device/type ("0" for a disk).
        with tempfile.TemporaryDirectory() as root:
            make_disk(root, "sda", "Internal SSD", 500118192, card_type="0")
            self.assertEqual(confirm.target_disk(root, "")[0], "sda")

    def test_says_so_when_there_is_no_internal_disk(self):
        with tempfile.TemporaryDirectory() as root:
            self.assertIsNone(confirm.target_disk(root, ""))
            make_disk(root, "sdc", "USB Backup Drive", 4_000_000_000, usb=True)
            self.assertIsNone(confirm.target_disk(root, ""))

    def test_without_an_internal_disk_it_refuses_and_erases_nothing(self):
        run = Run(timeout=0.8, disk=False)
        code, out = run.wait()
        self.assertEqual(code, 1, out)
        self.assertIn("no internal disk found", run.screen())
        self.assertNotIn("ERASE EVERYTHING", run.screen())
        self.assertEqual(Path(run.autoinstall).read_text(), AUTOINSTALL)

    def test_confirming_pins_the_disk_that_was_shown(self):
        run = Run()
        fd = opener(run)
        os.write(fd, event(EV_KEY, KEY_A, 1))
        code, out = run.wait()
        os.close(fd)
        self.assertEqual(code, 0, out)
        self.assertIn("panelkeeper-confirm: confirmed: /dev/sda", Path(run.serial).read_text())
        settings = yaml.safe_load(Path(run.autoinstall).read_text())["autoinstall"]
        self.assertEqual(
            settings["storage"]["layout"], {"name": "direct", "match": {"path": "/dev/sda"}}
        )
        self.assertEqual(settings["version"], 1)

    def test_not_confirming_leaves_the_settings_alone(self):
        run = Run(timeout=0.5)
        code, _ = run.wait()
        self.assertEqual(code, 1)
        self.assertEqual(Path(run.autoinstall).read_text(), AUTOINSTALL)


if __name__ == "__main__":
    unittest.main()
