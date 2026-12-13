"""Who may read input devices on a tablet: nobody through the input group, which would let them
read every keystroke. sway gets its devices from logind; the agent reads touchscreens only,
through a udev rule (docs/04-agent-linux.md Decision 35)."""

import re
import unittest
from pathlib import Path

INSTALLER = Path(__file__).resolve().parent.parent
SETUP = INSTALLER / "setup-target.sh"
AGENT_UNIT = INSTALLER / "rootfs/etc/systemd/system/panelkeeper-agent.service"
RULES = INSTALLER / "rootfs/etc/udev/rules.d/90-panelkeeper.rules"


def rules():
    """The rules as lists of their comma-separated parts, comments left out."""
    lines = [l.strip() for l in RULES.read_text(encoding="utf-8").splitlines()]
    return [[p.strip() for p in l.split(",")] for l in lines if l and not l.startswith("#")]


def input_rules():
    return [r for r in rules() if 'SUBSYSTEM=="input"' in r]


class NoInputGroup(unittest.TestCase):
    def test_setup_puts_no_user_in_it(self):
        groups = re.findall(r"--groups (\S+)", SETUP.read_text(encoding="utf-8"))
        self.assertEqual(len(groups), 2, "the panelkeeper and kiosk users")
        for g in groups:
            with self.subTest(groups=g):
                self.assertNotIn("input", g.split(","))

    def test_agent_unit_adds_no_input_group(self):
        lines = AGENT_UNIT.read_text(encoding="utf-8").splitlines()
        groups = [l.partition("=")[2].split() for l in lines if l.startswith("SupplementaryGroups=")]
        self.assertEqual(groups, [["video", "render"]])


class TouchscreenRule(unittest.TestCase):
    def test_gives_the_agent_read_only_access_to_touchscreens(self):
        found = input_rules()
        self.assertTrue(any('ENV{ID_INPUT_TOUCHSCREEN}=="1"' in r for r in found))
        for r in found:
            with self.subTest(rule=r):
                self.assertIn('KERNEL=="event*"', r)
                self.assertIn('GROUP="panelkeeper"', r)
                # Read only: writing to an evdev node injects events.
                self.assertIn('MODE="0640"', r)

    def test_also_matches_what_the_agent_takes_for_a_touchscreen(self):
        # agent-linux/src/touch.ts also takes a device with "touch" in its name.
        by_name = [r for r in input_rules() if any("ATTRS{name}" in p for p in r)]
        self.assertEqual(len(by_name), 1)
        self.assertIn('ATTRS{name}=="*[Tt]ouch*"', by_name[0])
        # but never a keyboard, whatever it is called.
        self.assertIn('ENV{ID_INPUT_KEYBOARD}!="1"', by_name[0])

    def test_nothing_else_about_input_devices(self):
        for r in input_rules():
            with self.subTest(rule=r):
                self.assertFalse(any(p.startswith(("RUN", "OWNER", "TAG")) for p in r))


if __name__ == "__main__":
    unittest.main()
