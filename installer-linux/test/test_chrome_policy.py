"""Checks the kiosk's Chrome policy (rootfs/etc/opt/chrome/policies/managed/panelkeeper.json)."""

import json
import unittest
from pathlib import Path

POLICY = (
    Path(__file__).resolve().parent.parent
    / "rootfs/etc/opt/chrome/policies/managed/panelkeeper.json"
)


def policy():
    return json.loads(POLICY.read_text(encoding="utf-8"))


class ChromePolicy(unittest.TestCase):
    def test_translate_is_off(self):
        self.assertIs(policy()["TranslateEnabled"], False)

    def test_leaves_devtools_to_chrome(self):
        # DeveloperToolsAvailability 2 also hides every page from the agent's connection on
        # 127.0.0.1:9222, so the kiosk can't be driven. Chrome already refuses DevTools in the
        # kiosk without it; the VM test presses F12 to check (Decision 34).
        self.assertNotIn("DeveloperToolsAvailability", policy())

    def test_file_urls_are_blocked(self):
        self.assertIn("file://*", policy()["URLBlocklist"])

    def test_first_line_is_a_lone_brace(self):
        # test/vm-update.sh adds a policy after the "{" on line 1.
        self.assertEqual(POLICY.read_text(encoding="utf-8").splitlines()[0], "{")


if __name__ == "__main__":
    unittest.main()
