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

    def test_devtools_are_off(self):
        # 2: not available. The agent's own connection on 127.0.0.1:9222 is a command-line
        # switch, not DevTools in the browser, and the VM test checks it still works.
        self.assertEqual(policy()["DeveloperToolsAvailability"], 2)

    def test_file_urls_are_blocked(self):
        self.assertIn("file://*", policy()["URLBlocklist"])

    def test_first_line_is_a_lone_brace(self):
        # test/vm-update.sh adds a policy after the "{" on line 1.
        self.assertEqual(POLICY.read_text(encoding="utf-8").splitlines()[0], "{")


if __name__ == "__main__":
    unittest.main()
