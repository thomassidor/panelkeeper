#!/usr/bin/env python3
"""Renders autoinstall.yaml and bootstrap.json from the template and .env values (build.sh).

    render.py TEMPLATE USER_DATA BOOTSTRAP_JSON

The values come from PKR_<KEY> environment variables, the admin password's hash from
PK_RENDER_ADMIN_HASH, so no secret is ever on a command line. Without PKR_PK_WIFI_SSID the
template's `wifis:` block is left out, and the tablet uses a network cable only; without
PKR_PK_ADMIN_SSH_PUBKEY (with PK_SSH=off) its `authorized-keys:` block is.
"""

import hashlib
import json
import os
import re
import sys


def yaml_str(value):
    """A YAML double-quoted scalar, ASCII only, that every YAML parser reads back as `value`.

    Not json.dumps: it writes a character outside the BMP, such as an emoji in a Wi-Fi name, as a
    JSON surrogate pair (\\ud83d\\ude00). YAML has no surrogate pairs, so PyYAML (Subiquity) reads
    two lone surrogates and libyaml (netplan) refuses the file. YAML's \\U escape takes the whole
    code point.
    """
    out = []
    for ch in value:
        code = ord(ch)
        if ch in '"\\':
            out.append("\\" + ch)
        elif 0x20 <= code < 0x7F:
            out.append(ch)
        elif code <= 0xFF:
            out.append(f"\\x{code:02x}")
        elif code <= 0xFFFF:
            out.append(f"\\u{code:04x}")
        else:
            out.append(f"\\U{code:08x}")
    return '"' + "".join(out) + '"'


def values(environ):
    v = {k[4:]: val for k, val in environ.items() if k.startswith("PKR_")}
    if v.get("PK_WIFI_SSID"):
        # WPA2 PSK = PBKDF2-HMAC-SHA1(passphrase, ssid, 4096, 32 bytes), as wpa_passphrase does.
        v["PK_WIFI_PSK_HEX"] = hashlib.pbkdf2_hmac(
            "sha1", v["PK_WIFI_PSK"].encode(), v["PK_WIFI_SSID"].encode(), 4096, 32
        ).hex()
    v["PK_ADMIN_PASSWORD_HASH"] = environ["PK_RENDER_ADMIN_HASH"]
    return v


def without(template, block):
    """The template without a block: the line that is `block`, and the more indented ones under it."""
    out, depth = [], None
    for line in template.splitlines(keepends=True):
        indent = len(line) - len(line.lstrip(" "))
        if depth is not None and (not line.strip() or indent > depth):
            continue
        depth = indent if line.strip() == block else None
        if depth is None:
            out.append(line)
    return "".join(out)


def render(template, v):
    if not v.get("PK_WIFI_SSID"):
        template = without(template, "wifis:")
    if not v.get("PK_ADMIN_SSH_PUBKEY"):
        template = without(template, "authorized-keys:")

    def fill(m):
        key = m.group(1)
        if key == "PK_WIFI_PSK":
            raise SystemExit("template must not contain the plain Wi-Fi passphrase")
        return yaml_str(v[key])

    return re.sub(r"\{\{(\w+)\}\}", fill, template)


def bootstrap(v):
    return {
        "controllerUrl": v["PK_CONTROLLER_URL"].rstrip("/"),
        "enrollmentToken": v["PK_ENROLLMENT_TOKEN"],
        "name": v["PK_DEVICE_NAME"],
    }


def main(argv):
    tmpl, user_data, bootstrap_json = argv
    v = values(os.environ)
    with open(tmpl, encoding="utf-8") as f:
        text = render(f.read(), v)
    with open(user_data, "w", encoding="utf-8") as f:
        f.write(text)
    with open(bootstrap_json, "w", encoding="utf-8") as f:
        json.dump(bootstrap(v), f)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
