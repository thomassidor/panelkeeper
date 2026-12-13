"""PK_SSH: SSH on (as Ubuntu sets it up), from the LAN only, or off (docs/04-agent-linux.md
Decision 36). setup-target.sh applies it; the VM test checks `lan` with the tablet's own sshd."""

import re
import unittest
from pathlib import Path

INSTALLER = Path(__file__).resolve().parent.parent
LAN = INSTALLER / "sshd-lan.conf"
SETUP = INSTALLER / "setup-target.sh"
BUILD = INSTALLER / "build.sh"

PRIVATE = {
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "127.0.0.0/8",
    "::1", "fc00::/7", "fe80::/10",
}


class LanOnly(unittest.TestCase):
    def test_turns_away_everyone_from_outside_the_private_ranges(self):
        lines = [l.strip() for l in LAN.read_text(encoding="utf-8").splitlines()]
        lines = [l for l in lines if l and not l.startswith("#")]
        self.assertEqual(len(lines), 2, lines)
        match = re.fullmatch(r"Match Address \*,(\S+)", lines[0])
        self.assertIsNotNone(match, lines[0])
        self.assertEqual({a.removeprefix("!") for a in match.group(1).split(",")}, PRIVATE)
        self.assertTrue(all(a.startswith("!") for a in match.group(1).split(",")))
        self.assertEqual(lines[1], "DenyUsers *")


class Setup(unittest.TestCase):
    def test_build_puts_the_mode_and_the_file_in_the_payload(self):
        text = BUILD.read_text(encoding="utf-8")
        self.assertIn('"$payload/ssh"', text)
        self.assertIn('"$here/sshd-lan.conf"', text)

    def test_setup_applies_each_mode(self):
        text = SETUP.read_text(encoding="utf-8")
        case = re.search(r'case \$ssh in\n(.*?)\nesac', text, re.S)
        self.assertIsNotNone(case)
        body = case.group(1)
        self.assertRegex(body, r"(?m)^\s*lan\) .*install .*sshd-lan\.conf\"? /etc/ssh/sshd_config\.d/")
        self.assertRegex(body, r"(?m)^\s*off\) .*systemctl mask ssh\.service ssh\.socket")
        # An older payload has no ssh file: SSH stays on, as before.
        self.assertIn('ssh=on', text)


if __name__ == "__main__":
    unittest.main()
