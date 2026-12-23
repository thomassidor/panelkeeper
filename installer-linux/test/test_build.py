"""Tests for build.sh's checks of the settings file; they all run before anything is built."""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "build.sh"

GOOD = {
    "PK_HOSTNAME": "panel-hall",
    "PK_DEVICE_NAME": '"Hall"',
    "PK_WIFI_SSID": "example-wifi",
    "PK_WIFI_PSK": "not-a-real-password",
    "PK_WIFI_COUNTRY": "DK",
    "PK_ADMIN_USER": "pkadmin",
    "PK_ADMIN_SSH_PUBKEY": '"ssh-ed25519 AAAA test"',
    "PK_CONTROLLER_URL": "https://panelkeeper.example.com",
    "PK_ENROLLMENT_TOKEN": "pk_enr_test",
    "PK_TIMEZONE": "Etc/UTC",
    "PK_KEYBOARD": "us",
    # Missing on purpose: a settings file that passes every check stops here.
    "PK_AGENT_TARBALL": "/nonexistent/agent.tar.gz",
}


@unittest.skipIf(os.name == "nt", "build.sh runs in Linux or WSL")
@unittest.skipUnless(shutil.which("bash") and shutil.which("openssl"), "needs bash and openssl")
class Settings(unittest.TestCase):
    def build(self, *args, **changes):
        """build.sh's error message for GOOD with `changes` (None leaves a key out)."""
        settings = {k: v for k, v in {**GOOD, **changes}.items() if v is not None}
        with tempfile.TemporaryDirectory() as tmp:
            env = Path(tmp, "test.env")
            env.write_text("".join(f"{k}={v}\n" for k, v in settings.items()))
            r = subprocess.run(
                ["bash", str(SCRIPT), "--cidata", "--env", str(env), "--out", str(Path(tmp, "out")), *args],
                capture_output=True,
                text=True,
            )
        self.assertNotEqual(r.returncode, 0)
        return r.stderr

    def test_good_settings_pass_the_checks(self):
        self.assertIn("no agent tarball", self.build())

    def test_time_zones(self):
        for tz in ["Etc/UTC", "UTC", "Europe/Copenhagen", "America/Argentina/Buenos_Aires", "Etc/GMT+1"]:
            with self.subTest(tz=tz):
                self.assertIn("no agent tarball", self.build(PK_TIMEZONE=tz))
        for tz in ["../../etc/passwd", "Europe/Copenhagen extra", "/Europe/Copenhagen", "Europe//Oslo"]:
            with self.subTest(tz=tz):
                self.assertIn("PK_TIMEZONE", self.build(PK_TIMEZONE=f'"{tz}"'))

    @unittest.skipUnless(Path("/usr/share/zoneinfo/Etc/UTC").exists(), "needs the time zone database")
    def test_a_time_zone_that_does_not_exist(self):
        self.assertIn("PK_TIMEZONE", self.build(PK_TIMEZONE="Mars/Olympus_Mons"))

    def test_quoted_values_end_at_their_closing_quote(self):
        # What the time zone check quotes back is what was read.
        for line, value in [
            ('"Mars/One" # was "Etc/UTC"', "Mars/One"),
            ("'Mars/One' # was 'Etc/UTC'", "Mars/One"),
            ("'Mars/One' # not \"UTC\"", "Mars/One"),
            ('"Mars "One" x"', 'Mars "One" x'),
            ("'Mars #1'", "Mars #1"),
            ("\"Mars 'One' #1\"  ", "Mars 'One' #1"),
        ]:
            with self.subTest(line=line):
                self.assertIn(f"PK_TIMEZONE '{value}' is not", self.build(PK_TIMEZONE=line))

    def test_keyboard_layouts(self):
        for layout in ["us", "dk", "gb", "latam"]:
            with self.subTest(layout=layout):
                self.assertIn("no agent tarball", self.build(PK_KEYBOARD=layout))
        for layout in ["US", "d", "us dk", "us;reboot", "dk(nodeadkeys)"]:
            with self.subTest(layout=layout):
                self.assertIn("PK_KEYBOARD", self.build(PK_KEYBOARD=f'"{layout}"'))

    def test_wifi_is_optional(self):
        no_wifi = {"PK_WIFI_SSID": None, "PK_WIFI_PSK": None, "PK_WIFI_COUNTRY": None}
        self.assertIn("no agent tarball", self.build(**no_wifi))

    def test_but_all_of_it_or_none(self):
        for missing in ["PK_WIFI_PSK", "PK_WIFI_COUNTRY"]:
            with self.subTest(missing=missing):
                self.assertIn(missing, self.build(**{missing: None}))
        error = self.build(PK_WIFI_SSID=None)
        self.assertIn("PK_WIFI_SSID", error)

    def test_refuses_a_plain_http_controller_address(self):
        error = self.build(PK_CONTROLLER_URL="http://panelkeeper.example.com")
        self.assertIn("PK_CONTROLLER_URL", error)
        self.assertIn("--insecure", error)

    def test_takes_a_plain_http_address_with_insecure(self):
        self.assertIn("no agent tarball", self.build("--insecure", PK_CONTROLLER_URL="http://10.0.2.2:8470"))

    def test_ssh_modes(self):
        for mode in ["on", "lan", "off", None]:
            with self.subTest(mode=mode):
                self.assertIn("no agent tarball", self.build(PK_SSH=mode))
        for mode in ["yes", "LAN", "lan off", "192.168.0.0/16"]:
            with self.subTest(mode=mode):
                self.assertIn("PK_SSH", self.build(PK_SSH=f'"{mode}"'))

    def test_no_key_is_needed_with_ssh_off(self):
        self.assertIn("no agent tarball", self.build(PK_SSH="off", PK_ADMIN_SSH_PUBKEY=None))
        self.assertIn("PK_ADMIN_SSH_PUBKEY", self.build(PK_ADMIN_SSH_PUBKEY=None))

    def test_refuses_what_the_example_file_has(self):
        # A stick made with them would erase a tablet that could then never join.
        self.assertIn("PK_ENROLLMENT_TOKEN", self.build(PK_ENROLLMENT_TOKEN="pk_enr_…"))
        self.assertIn("PK_ADMIN_SSH_PUBKEY", self.build(PK_ADMIN_SSH_PUBKEY='"ssh-ed25519 AAAA… you@laptop"'))


if __name__ == "__main__":
    unittest.main()
