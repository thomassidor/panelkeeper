#!/usr/bin/python3 -I
"""Makes the tablet use less power (docs/04-agent-linux.md, Decision 20).

`power.py apply` runs at boot, `power.py restore` when panelkeeper-power.service stops. It never
touches the screen, and leaves alone every device it doesn't know to be safe (the touchscreen).

/etc/panelkeeper-power.json, if there is one, turns parts on or off: {"wifi": false}, or
{"sata": true, "pcie": true}. The names are in DEFAULTS. Restart panelkeeper-power.service after
changing it.
"""

import json
import subprocess
import sys
from pathlib import Path

CONFIG = "etc/panelkeeper-power.json"
STATE = "run/panelkeeper-power.json"  # what to restore: [[path or "wifi:<interface>", value], …]
DEFAULTS = {
    "cpu": True,
    "noTurbo": False,  # may cost more than it saves: the CPU then works for longer
    "wifi": True,
    # Off unless turned on (Decision 37): some hardware gets disk or Wi-Fi errors with link power
    # saving, and a wall tablet is on mains anyway.
    "sata": False,
    "pcie": False,
    "audio": True,
    "cameras": True,
}


def log(message):
    print(message, flush=True)


def write(path, value):
    path.write_text(value)


def iw(*args):
    """Its output, or None if it failed."""
    try:
        result = subprocess.run(
            ["iw", *args], check=False, capture_output=True, text=True, timeout=10
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    return result.stdout if result.returncode == 0 else None


class Power:
    def __init__(self, root="/", run_iw=iw):
        self.root = Path(root)
        self.iw = run_iw
        self.state = self.root / STATE
        self.saved = {}

    def config(self):
        config = dict(DEFAULTS)
        try:
            given = json.loads((self.root / CONFIG).read_text())
            if not isinstance(given, dict):
                raise ValueError("not an object")
        except FileNotFoundError:
            return config
        except (OSError, ValueError) as err:
            log(f"ignoring /{CONFIG}: {err}")
            return config
        for name, value in given.items():
            if name in DEFAULTS and isinstance(value, bool):
                config[name] = value
            else:
                log(f"ignoring {name!r} in /{CONFIG}")
        return config

    def apply(self):
        self.saved = self.read_state()
        config = self.config()
        try:
            for name, enabled in config.items():
                if enabled:
                    getattr(self, name)()
        finally:
            self.state.parent.mkdir(parents=True, exist_ok=True)
            self.state.write_text(json.dumps(list(self.saved.items())))

    def restore(self):
        for key, value in reversed(self.read_state().items()):
            if key.startswith("wifi:"):
                self.iw("dev", key.removeprefix("wifi:"), "set", "power_save", value)
                continue
            try:
                write(self.root / key, value)
            except OSError as err:
                log(f"/{key}: {err}")
        self.state.unlink(missing_ok=True)

    def read_state(self):
        try:
            return dict(json.loads(self.state.read_text()))
        except (OSError, ValueError, TypeError):
            return {}

    # ------------------------------------------------------------------ the parts

    def cpu(self):
        cpu = self.root / "sys/devices/system/cpu"
        for policy in sorted(cpu.glob("cpufreq/policy*")):
            driver = read(policy / "scaling_driver")
            available = (read(policy / "scaling_available_governors") or "").split()
            # With these drivers "powersave" still speeds up when there is work. With any other
            # it means always the lowest speed.
            if driver in ("intel_pstate", "amd-pstate-epp"):
                self.set(policy / "scaling_governor", "powersave")
            elif "schedutil" in available:
                self.set(policy / "scaling_governor", "schedutil")
            # Newer CPUs only; the Venue's has the energy_perf_bias below.
            preferences = (read(policy / "energy_performance_available_preferences") or "").split()
            if "power" in preferences:
                self.set(policy / "energy_performance_preference", "power")
        for path in sorted(cpu.glob("cpu[0-9]*/power/energy_perf_bias")):
            self.set(path, "15")  # 0 = fastest, 15 = most efficient

    def noTurbo(self):  # noqa: N802 - named as in the config
        self.set(self.root / "sys/devices/system/cpu/intel_pstate/no_turbo", "1")

    def wifi(self):
        for phy in sorted(self.root.glob("sys/class/net/*/phy80211")):
            name = phy.parent.name
            before = self.iw("dev", name, "get", "power_save")
            if before is None:
                log(f"{name}: can't read Wi-Fi power saving")
            elif "Power save: on" not in before:
                if self.iw("dev", name, "set", "power_save", "on") is None:
                    log(f"{name}: can't turn on Wi-Fi power saving")
                else:
                    log(f"{name}: Wi-Fi power saving on")
                    self.saved.setdefault(f"wifi:{name}", "off")

    def sata(self):
        # Not min_power: that one can lose data on some SSDs.
        for path in sorted(
            self.root.glob("sys/class/scsi_host/host*/link_power_management_policy")
        ):
            self.set(path, "med_power_with_dipm")

    def pcie(self):
        self.set(self.root / "sys/module/pcie_aspm/parameters/policy", "powersave")

    def audio(self):
        self.set(self.root / "sys/module/snd_hda_intel/parameters/power_save", "1")
        # While awake, the HDMI sound device keeps part of the graphics chip on too.
        for device in sorted(self.root.glob("sys/bus/pci/devices/*")):
            if (read(device / "class") or "").startswith("0x0403"):
                self.set(device / "power/control", "auto")

    def cameras(self):
        usb = self.root / "sys/bus/usb/devices"
        for path in sorted(usb.glob("*:*/bInterfaceClass")):
            if read(path) == "0e":  # video
                self.set(usb / path.parent.name.split(":")[0] / "power/control", "auto")

    def set(self, path, value):
        """Writes a setting if this tablet has it, and remembers what it was."""
        before = read(path)
        if before is None or before == value:
            return
        key = path.relative_to(self.root).as_posix()
        try:
            write(path, value)
        except OSError as err:
            log(f"/{key}: {err}")
            return
        log(f"/{key}: {before} -> {value}")
        self.saved.setdefault(key, before)


def read(path):
    """A setting, or None. Of a list of choices ("a [b] c"), the one in use."""
    try:
        text = path.read_text().strip()
    except (OSError, ValueError):
        return None
    for word in text.split():
        if word.startswith("[") and word.endswith("]"):
            return word[1:-1]
    return text


def main(argv):
    if argv == ["apply"]:
        Power().apply()
        return 0
    if argv == ["restore"]:
        Power().restore()
        return 0
    print("usage: power.py apply | restore", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
