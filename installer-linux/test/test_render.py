"""Tests for render.py, which fills in autoinstall.yaml for build.sh."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
SCRIPT = HERE.parent / "render.py"
TEMPLATE = HERE.parent / "autoinstall.yaml.tmpl"
sys.path.insert(0, str(SCRIPT.parent))
render = __import__("render")

ENV = {
    "PKR_PK_HOSTNAME": "panel-hallway",
    "PKR_PK_WIFI_SSID": "Café 😀 \"Example-Panels\"",
    "PKR_PK_WIFI_PSK": "correct horse",
    "PKR_PK_WIFI_COUNTRY": "DK",
    "PKR_PK_ADMIN_USER": "pkadmin",
    "PKR_PK_ADMIN_SSH_PUBKEY": "ssh-ed25519 AAAA test",
    "PKR_PK_CONTROLLER_URL": "https://panelkeeper.example/",
    "PKR_PK_ENROLLMENT_TOKEN": "pk_enr_abc",
    "PKR_PK_DEVICE_NAME": "Køkken 🏠",
    "PKR_PK_TIMEZONE": "Europe/Copenhagen",
    "PKR_PK_KEYBOARD": "dk",
    "PK_RENDER_ADMIN_HASH": "$6$salt$hash/with.dots",
}

LOADERS = [yaml.SafeLoader] + ([yaml.CSafeLoader] if hasattr(yaml, "CSafeLoader") else [])


class YamlStrings(unittest.TestCase):
    def test_every_value_reads_back_the_same(self):
        cases = ["Example-Panels", "Café", "😀 Wi-Fi 🏠", 'quote " and \\ back', "tab\tnew\nline",
                 "del\x7f", "# not a comment", "key: value", "- dash", "${HOME} `x` $(y)",
                 " ﻿", ""]
        for value in cases:
            text = render.yaml_str(value)
            self.assertTrue(text.isascii(), text)
            for loader in LOADERS:  # PyYAML as Subiquity uses it; libyaml as netplan does
                self.assertEqual(yaml.load(f"k: {text}\n", Loader=loader), {"k": value}, loader)

    def test_an_emoji_is_one_escape_not_a_surrogate_pair(self):
        # json.dumps writes "\ud83d\ude00", which YAML reads as two lone surrogates.
        self.assertEqual(render.yaml_str("😀"), '"\\U0001f600"')


WIRED = {k: v for k, v in ENV.items() if "_WIFI_" not in k}


class Rendering(unittest.TestCase):
    def run_script(self, values=ENV):
        with tempfile.TemporaryDirectory() as d:
            user_data, bootstrap = Path(d, "user-data"), Path(d, "bootstrap.json")
            env = {**{k: v for k, v in os.environ.items() if not k.startswith("PKR_")}, **values}
            subprocess.run([sys.executable, SCRIPT, TEMPLATE, user_data, bootstrap],
                           env=env, check=True)
            return user_data.read_text(encoding="utf-8"), json.loads(
                bootstrap.read_text(encoding="utf-8"))

    def test_a_wifi_name_with_an_emoji_survives(self):
        text, _ = self.run_script()
        for loader in LOADERS:
            doc = yaml.load(text, Loader=loader)["autoinstall"]
            wifis = doc["network"]["wifis"]
            (aps,) = [w["access-points"] for w in wifis.values()]
            self.assertEqual(list(aps), ['Café 😀 "Example-Panels"'])
            self.assertEqual(doc["identity"]["hostname"], "panel-hallway")

    def test_writes_the_psk_not_the_passphrase(self):
        text, _ = self.run_script()
        self.assertNotIn("correct horse", text)
        self.assertIn(render.values(ENV)["PK_WIFI_PSK_HEX"], text)

    def test_without_wifi_only_the_wired_network(self):
        text, bootstrap = self.run_script(WIRED)
        self.assertNotIn("{{PK_", text)
        for loader in LOADERS:
            doc = yaml.load(text, Loader=loader)["autoinstall"]
            self.assertNotIn("wifis", doc["network"])
            self.assertEqual(doc["network"]["ethernets"]["wired"]["dhcp4"], True)
            self.assertEqual(doc["storage"]["layout"]["name"], "direct")
        self.assertEqual(bootstrap["enrollmentToken"], "pk_enr_abc")

    def test_the_bootstrap_file(self):
        _, bootstrap = self.run_script()
        self.assertEqual(bootstrap, {
            "controllerUrl": "https://panelkeeper.example",
            "enrollmentToken": "pk_enr_abc",
            "name": "Køkken 🏠",
        })


if __name__ == "__main__":
    unittest.main()
