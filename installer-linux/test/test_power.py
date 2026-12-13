"""Tests for the power tuning (rootfs/opt/panelkeeper/lib/power.py), on a made-up /sys."""

import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOTFS = Path(__file__).resolve().parent.parent / "rootfs"
SCRIPT = ROOTFS / "opt/panelkeeper/lib/power.py"
spec = importlib.util.spec_from_file_location("power", SCRIPT)
power = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(power)

CPU = "sys/devices/system/cpu"
GOVERNOR = f"{CPU}/cpufreq/policy0/scaling_governor"
EPB = f"{CPU}/cpu0/power/energy_perf_bias"
TURBO = f"{CPU}/intel_pstate/no_turbo"
SATA = "sys/class/scsi_host/host0/link_power_management_policy"
ASPM = "sys/module/pcie_aspm/parameters/policy"
AUDIO = "sys/module/snd_hda_intel/parameters/power_save"
AUDIO_PCI = "sys/bus/pci/devices/0000:00:1b.0/power/control"
WIFI_PCI = "sys/bus/pci/devices/0000:01:00.0/power/control"
CAMERA = "sys/bus/usb/devices/1-4/power/control"
KEYBOARD = "sys/bus/usb/devices/1-5/power/control"

VENUE = {
    f"{CPU}/cpufreq/policy0/scaling_driver": "intel_pstate",
    GOVERNOR: "performance",
    EPB: "6",
    TURBO: "0",
    SATA: "max_performance",
    ASPM: "[default] performance powersave powersupersave",
    AUDIO: "0",
    "sys/bus/pci/devices/0000:00:1b.0/class": "0x040300",
    AUDIO_PCI: "on",
    "sys/bus/pci/devices/0000:01:00.0/class": "0x028000",
    WIFI_PCI: "on",
    "sys/bus/usb/devices/1-4:1.0/bInterfaceClass": "0e",
    "sys/bus/usb/devices/1-4:1.1/bInterfaceClass": "0e",
    CAMERA: "on",
    "sys/bus/usb/devices/1-5:1.0/bInterfaceClass": "03",
    KEYBOARD: "on",
    "sys/class/net/wlp1s0/phy80211/index": "0",
    "sys/class/net/eth0/address": "x",
}


class PowerTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.wifi = "off"
        self.iw_calls = []
        self.logged = []
        power.log = self.logged.append
        for rel, text in VENUE.items():
            self.put(rel, text)

    def put(self, rel, text):
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text + "\n")

    def get(self, rel):
        return (self.root / rel).read_text().strip()

    def iw(self, *args):
        self.iw_calls.append(args)
        if self.wifi is None:
            return None
        if "set" in args:
            self.wifi = args[-1]
        return f"Power save: {self.wifi}\n"

    def power(self):
        return power.Power(self.root, self.iw)

    def config(self, text):
        self.put("etc/panelkeeper-power.json", text)

    def test_saves_power_everywhere_that_is_safe(self):
        self.power().apply()
        self.assertEqual(self.get(GOVERNOR), "powersave")
        self.assertEqual(self.get(EPB), "15")
        self.assertEqual(self.get(AUDIO), "1")
        self.assertEqual(self.get(AUDIO_PCI), "auto")
        self.assertEqual(self.get(CAMERA), "auto")
        self.assertEqual(self.wifi, "on")

    def test_leaves_sata_and_pcie_links_alone(self):
        # Some hardware gets disk or Wi-Fi errors with link power saving, and a wall tablet is on
        # mains anyway (Decision 37).
        self.power().apply()
        self.assertEqual(self.get(SATA), "max_performance")
        self.assertEqual(self.get(ASPM), VENUE[ASPM])
        saved = json.loads((self.root / power.STATE).read_text())
        self.assertFalse({SATA, ASPM} & {key for key, _ in saved})

    def test_sata_and_pcie_can_be_turned_on(self):
        self.config('{"sata": true, "pcie": true}')
        self.power().apply()
        self.assertEqual(self.get(SATA), "med_power_with_dipm")
        self.assertEqual(self.get(ASPM), "powersave")

    def test_leaves_turbo_and_other_devices_alone(self):
        self.power().apply()
        self.assertEqual(self.get(TURBO), "0")
        self.assertEqual(self.get(WIFI_PCI), "on")
        self.assertEqual(self.get(KEYBOARD), "on")
        self.assertFalse(any("eth0" in c for c in self.iw_calls))

    def test_turbo_can_be_turned_off(self):
        self.config('{"noTurbo": true}')
        self.power().apply()
        self.assertEqual(self.get(TURBO), "1")

    def test_a_group_can_be_turned_off(self):
        self.config('{"wifi": false, "audio": false}')
        self.power().apply()
        self.assertEqual(self.wifi, "off")
        self.assertEqual(self.get(AUDIO), "0")
        self.assertEqual(self.get(CAMERA), "auto")

    def test_a_broken_config_means_the_defaults(self):
        for text in ("{", "[]", '{"wifi": "no"}'):
            with self.subTest(text):
                self.config(text)
                self.assertTrue(self.power().config()["wifi"])
                self.assertIn("panelkeeper-power.json", self.logged[-1])

    def test_restore_puts_everything_back(self):
        self.config('{"noTurbo": true, "sata": true, "pcie": true}')
        before = {rel: self.get(rel) for rel in VENUE}
        self.power().apply()
        self.power().restore()
        before[ASPM] = "default"  # the kernel would show it in brackets again
        self.assertEqual({rel: self.get(rel) for rel in VENUE}, before)
        self.assertEqual(self.wifi, "off")
        self.assertFalse((self.root / power.STATE).exists())

    def test_applying_twice_still_remembers_the_first_values(self):
        self.power().apply()
        self.put(GOVERNOR, "performance")
        self.power().apply()
        self.put(GOVERNOR, "powersave")
        self.power().restore()
        self.assertEqual(self.get(GOVERNOR), "performance")
        self.assertEqual(self.get(SATA), "max_performance")

    def test_only_records_what_it_changed(self):
        self.put(GOVERNOR, "powersave")
        self.power().apply()
        saved = json.loads((self.root / power.STATE).read_text())
        self.assertNotIn(GOVERNOR, [key for key, _ in saved])

    def test_powersave_would_pin_other_cpu_drivers_to_their_lowest_speed(self):
        self.put(f"{CPU}/cpufreq/policy0/scaling_driver", "intel_cpufreq")
        self.put(f"{CPU}/cpufreq/policy0/scaling_available_governors", "performance schedutil")
        self.power().apply()
        self.assertEqual(self.get(GOVERNOR), "schedutil")

    def test_nothing_to_tune(self):
        empty = self.root / "empty"
        empty.mkdir()
        power.Power(empty, self.iw).apply()
        power.Power(empty, self.iw).restore()

    def test_one_failure_does_not_stop_the_rest(self):
        self.config('{"pcie": true}')
        self.wifi = None  # no iw
        original = power.write
        self.addCleanup(setattr, power, "write", original)

        def write(path, value):
            if path.name == "policy":
                raise PermissionError("firmware owns ASPM")
            original(path, value)

        power.write = write
        self.power().apply()
        self.assertEqual(self.get(CAMERA), "auto")
        self.assertTrue(any("firmware owns ASPM" in line for line in self.logged))
        saved = json.loads((self.root / power.STATE).read_text())
        self.assertNotIn(ASPM, [key for key, _ in saved])


if __name__ == "__main__":
    unittest.main()
