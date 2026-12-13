"""Tests for the kiosk launcher (rootfs/opt/panelkeeper/bin/kiosk) reading kiosk.env.

kiosk.env is written by the agent (user panelkeeper) and read by the kiosk user, so the launcher
takes only the two settings it knows, in the form they can have, and never runs the file.
"""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

BIN = Path(__file__).resolve().parent.parent / "rootfs/opt/panelkeeper/bin"


@unittest.skipUnless(shutil.which("sh"), "needs a POSIX shell")
class KioskEnvTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        # The launcher and kiosk-config side by side, and a sway that says what it was given.
        for name in ("kiosk", "kiosk-config"):
            shutil.copy(BIN / name, self.tmp / name)
        fake = self.tmp / "fake"
        fake.mkdir()
        (fake / "sway").write_text('#!/bin/sh\necho "$PK_ROTATION $PK_ZOOM"\n')
        (fake / "sway").chmod(0o755)
        self.path = f"{fake}{os.pathsep}{os.environ['PATH']}"
        self.state = self.tmp / "state"
        self.state.mkdir()

    def launch(self, env_text=None):
        if env_text is not None:
            (self.state / "kiosk.env").write_text(env_text, newline="\n")
        out = subprocess.run(
            ["sh", str(self.tmp / "kiosk")],
            cwd=self.tmp,
            env={
                **os.environ,
                "PATH": self.path,
                "PK_STATE": str(self.state),
                "PK_SYS": str(self.tmp / "sys"),
                "XDG_RUNTIME_DIR": str(self.tmp),
            },
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        return out.strip()

    def test_defaults_without_a_file(self):
        self.assertEqual(self.launch(), "normal 1")

    def test_takes_what_the_agent_writes(self):
        self.assertEqual(self.launch("PK_ROTATION=90\nPK_ZOOM=1.25\n"), "90 1.25")
        self.assertEqual(self.launch("PK_ROTATION=270\nPK_ZOOM=2"), "270 2")

    def test_never_runs_it(self):
        for text in [
            "PK_ROTATION=90; touch pwned\n",
            "touch pwned\n",
            "PK_ZOOM=$(touch pwned)\n",
            "PK_ZOOM=`touch pwned`\n",
        ]:
            with self.subTest(text=text):
                self.assertEqual(self.launch(text), "normal 1")
                self.assertFalse((self.tmp / "pwned").exists())

    def test_ignores_other_keys_and_odd_values(self):
        text = (
            "LD_PRELOAD=/tmp/x.so\nPATH=/tmp\n"
            "PK_ROTATION=sideways\nPK_ROTATION= 90\nPK_ZOOM=1.2.3\nPK_ZOOM=.5\nPK_ZOOM=-1\n"
        )
        self.assertEqual(self.launch(text), "normal 1")

    def test_a_later_good_value_wins(self):
        self.assertEqual(self.launch("PK_ZOOM=bad\nPK_ZOOM=0.75\n"), "normal 0.75")


if __name__ == "__main__":
    unittest.main()
