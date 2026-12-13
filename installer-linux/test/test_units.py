"""Checks the agent's systemd unit (rootfs/etc/systemd/system/panelkeeper-agent.service)."""

import unittest
from pathlib import Path

UNIT = Path(__file__).resolve().parent.parent / "rootfs/etc/systemd/system/panelkeeper-agent.service"


def service():
    """The [Service] section's settings, the last value of each."""
    settings, section = {}, None
    for line in UNIT.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("["):
            section = line
        elif section == "[Service]":
            key, _, value = line.partition("=")
            settings[key] = value
    return settings


class AgentUnit(unittest.TestCase):
    def test_is_sandboxed(self):
        s = service()
        for key, value in {
            "ProtectSystem": "full",
            "ProtectHome": "yes",
            "PrivateTmp": "yes",
            "ProtectKernelModules": "yes",
            "ProtectControlGroups": "yes",
            "ProtectClock": "yes",
            "RestrictNamespaces": "yes",
            "LockPersonality": "yes",
            "RestrictRealtime": "yes",
            "SystemCallArchitectures": "native",
            # iw talks netlink (nl80211); systemctl and sudo a Unix socket.
            "RestrictAddressFamilies": "AF_UNIX AF_INET AF_INET6 AF_NETLINK",
        }.items():
            with self.subTest(key=key):
                self.assertEqual(s.get(key), value)

    def test_leaves_what_the_agent_needs(self):
        s = service()
        # execAsRoot goes through sudo (agent-linux/src/exec.ts).
        self.assertNotIn("NoNewPrivileges", s)
        # The agent writes the backlight and charge limit in /sys itself.
        self.assertNotIn("ProtectKernelTunables", s)
        # Cameras, the graphics chip and the touch screen.
        self.assertNotIn("PrivateDevices", s)
        self.assertNotIn("DevicePolicy", s)
        # Node's JIT writes code.
        self.assertNotIn("MemoryDenyWriteExecute", s)
        # The kiosk user reads kiosk.env, which the agent writes with the default mode.
        self.assertNotIn("UMask", s)

    def test_says_why_not_no_new_privileges(self):
        comments = [l for l in UNIT.read_text(encoding="utf-8").splitlines() if l.startswith("#")]
        self.assertTrue(any("NoNewPrivileges" in l and "sudo" in l for l in comments))


if __name__ == "__main__":
    unittest.main()
