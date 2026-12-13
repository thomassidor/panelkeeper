"""Tests for network-up.py's decisions. The real thing is tested by test-vm.sh --wifi."""

import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
network = __import__("network-up")


def config():
    return {
        "autoinstall": {
            "network": {
                "ethernets": {"wired": {"match": {"name": "en*"}}},
                "wifis": {"wlan0": {"access-points": {"Example-Panels": {"password": "ab12"}}}},
            }
        }
    }


class WifiCard(unittest.TestCase):
    def test_finds_only_wireless_interfaces(self):
        with tempfile.TemporaryDirectory() as root:
            os.makedirs(f"{root}/wlp1s0/wireless")
            os.makedirs(f"{root}/enp2s0")
            self.assertEqual(network.wifi_cards(root), ["wlp1s0"])

    def test_renames_the_placeholder_to_the_real_card(self):
        doc = config()
        network.use_wifi_card(doc, ["wlp1s0"])
        wifis = doc["autoinstall"]["network"]["wifis"]
        self.assertEqual(wifis, {"wlp1s0": {"access-points": {"Example-Panels": {"password": "ab12"}}}})

    def test_leaves_a_wired_only_config_alone(self):
        doc = config()
        del doc["autoinstall"]["network"]["wifis"]
        network.use_wifi_card(doc, ["wlp1s0"])
        self.assertEqual(doc["autoinstall"]["network"], {"ethernets": {"wired": {"match": {"name": "en*"}}}})

    def test_drops_wifi_without_a_card(self):
        doc = config()
        network.use_wifi_card(doc, [])
        self.assertNotIn("wifis", doc["autoinstall"]["network"])
        self.assertIn("ethernets", doc["autoinstall"]["network"])


class Explain(unittest.TestCase):
    def test_says_what_went_wrong(self):
        for cards, log, route, expected in (
            (["wlp1s0"], "CTRL-EVENT-SSID-TEMP-DISABLED reason=WRONG_KEY", False, "password"),
            (["wlp1s0"], "", False, "not found"),
            (["wlp1s0"], "CTRL-EVENT-CONNECTED", False, "no address"),
            (["wlp1s0"], "Trying to associate with SSID", False, "refused"),
            (["wlp1s0"], "CTRL-EVENT-CONNECTED", True, "firewall"),
            ([], "", False, "No Wi-Fi card"),
        ):
            with self.subTest(expected):
                self.assertIn(expected, network.explain(cards, "Example-Panels", log, route))

    def test_without_wifi_settings_it_is_the_cable(self):
        reason = network.explain(["wlp1s0"], None, "", False)
        self.assertIn("No network cable", reason)
        self.assertIn("PK_WIFI_SSID", reason)
        self.assertIn("firewall", network.explain([], None, "", True))


if __name__ == "__main__":
    unittest.main()
