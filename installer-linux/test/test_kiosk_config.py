"""Tests for the kiosk's sway config (rootfs/opt/panelkeeper/bin/kiosk-config) on a made-up /sys."""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "rootfs/opt/panelkeeper/bin/kiosk-config"


@unittest.skipUnless(shutil.which("sh"), "needs a POSIX shell")
class KioskConfigTest(unittest.TestCase):
    def config(self, rotation="normal", connectors=None, keyboard=None):
        """The config's lines, for `connectors` ({"card1-eDP-1": "connected", ...}) in /sys and
        `keyboard` as /etc/default/keyboard (None: no such file)."""
        with tempfile.TemporaryDirectory() as tmp:
            for name, status in (connectors or {}).items():
                d = Path(tmp) / "class/drm" / name
                d.mkdir(parents=True)
                (d / "status").write_text(f"{status}\n")
            keyboard_file = Path(tmp, "keyboard")
            if keyboard is not None:
                keyboard_file.write_text(keyboard)
            out = subprocess.run(
                ["sh", str(SCRIPT)],
                env={**os.environ, "PK_SYS": tmp, "PK_ROTATION": rotation,
                     "PK_KEYBOARD_FILE": str(keyboard_file)},
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        return out.splitlines()

    def test_turns_the_picture_clockwise(self):
        # sway's transform 90 turns the picture clockwise, like PK_ROTATION (the VM test showed it).
        for rotation, transform in [("normal", "normal"), ("90", "90"), ("180", "180"), ("270", "270")]:
            with self.subTest(rotation=rotation):
                self.assertIn(f"output * transform {transform}", self.config(rotation))

    def test_anything_else_is_normal(self):
        self.assertIn("output * transform normal", self.config("$(reboot)"))

    def test_ties_touch_to_the_built_in_panel(self):
        lines = self.config(
            "180",
            {"card1-DP-1": "connected", "card1-eDP-1": "connected", "card1-HDMI-A-1": "disconnected"},
        )
        self.assertIn("input type:touch map_to_output eDP-1", lines)
        self.assertIn("input type:tablet_tool map_to_output eDP-1", lines)

    def test_or_to_the_first_connected_screen(self):
        lines = self.config("90", {"card0-HDMI-A-1": "disconnected", "card0-Virtual-1": "connected"})
        self.assertIn("input type:touch map_to_output Virtual-1", lines)

    def test_leaves_touch_alone_without_a_screen(self):
        self.assertFalse([line for line in self.config("90") if "map_to_output" in line])

    def test_starts_chrome_and_nothing_else(self):
        lines = self.config()
        self.assertEqual([line for line in lines if line.startswith("exec")], ["exec /opt/panelkeeper/bin/kiosk-session"])
        self.assertIn("xwayland disable", lines)
        self.assertIn("swaynag_command -", lines)

    def test_uses_the_installed_keyboard_layout(self):
        # As Ubuntu's installer writes it from autoinstall's keyboard.layout (PK_KEYBOARD).
        lines = self.config(keyboard='XKBMODEL="pc105"\nXKBLAYOUT="dk"\nXKBVARIANT=""\nXKBOPTIONS=""\n')
        self.assertIn("input type:keyboard xkb_layout dk", lines)
        self.assertFalse([line for line in lines if "xkb_variant" in line])

    def test_and_its_variant(self):
        lines = self.config(keyboard='XKBLAYOUT="de"\nXKBVARIANT="nodeadkeys"\n')
        self.assertIn("input type:keyboard xkb_layout de", lines)
        self.assertIn("input type:keyboard xkb_variant nodeadkeys", lines)

    def test_sways_default_without_a_layout(self):
        for keyboard in [None, "", 'XKBLAYOUT="dk; exec reboot"\n', "XKBLAYOUT=$(reboot)\n"]:
            with self.subTest(keyboard=keyboard):
                self.assertFalse([line for line in self.config(keyboard=keyboard) if "xkb_" in line])
