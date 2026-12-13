"""The installer's payload, which holds the setup code, on the new system: copied there by
autoinstall's late-command, used and removed by setup-target.sh."""

import os
import re
import shutil
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
TEMPLATE = HERE.parent / "autoinstall.yaml.tmpl"
SETUP = HERE.parent / "setup-target.sh"


def late_commands():
    text = re.sub(r"\{\{\w+\}\}", '"x"', TEMPLATE.read_text(encoding="utf-8"))
    return yaml.safe_load(text)["autoinstall"]["late-commands"]


@unittest.skipIf(os.name == "nt", "needs Unix file modes")
@unittest.skipUnless(shutil.which("sh"), "needs a POSIX shell")
class Copying(unittest.TestCase):
    def test_only_root_can_read_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            src, target = Path(tmp, "cdrom/panelkeeper"), Path(tmp, "target")
            (src / "sub").mkdir(parents=True)
            (src / "bootstrap.json").write_text("{}")
            (src / "sub/file").write_text("x")
            for p in (src / "bootstrap.json", src / "sub/file"):
                p.chmod(0o644)
            target.mkdir()
            copy = late_commands()[0]
            self.assertIn("/cdrom/panelkeeper", copy)
            copy = copy.replace("/cdrom/panelkeeper", str(src)).replace("/target/", f"{target}/")
            subprocess.run(["sh", "-c", copy[len("sh -c ") :].strip("'")], check=True)

            dest = target / "opt/panelkeeper/install"
            self.assertEqual(stat.S_IMODE(dest.stat().st_mode), 0o700)
            for p in [dest / "bootstrap.json", dest / "sub", dest / "sub/file"]:
                with self.subTest(path=p.name):
                    self.assertTrue(p.exists())
                    self.assertEqual(stat.S_IMODE(p.stat().st_mode) & 0o077, 0)


class Removing(unittest.TestCase):
    def test_happens_however_setup_ends(self):
        text = SETUP.read_text(encoding="utf-8")
        trap = re.search(r"""^trap '[^']*rm -rf "\$P"[^']*' EXIT""", text, re.M)
        self.assertIsNotNone(trap, "setup-target.sh removes the payload in an EXIT trap")
        # Before anything that can fail.
        first_command = re.search(r"^(useradd|id |log )", text, re.M)
        self.assertLess(trap.start(), first_command.start())


if __name__ == "__main__":
    unittest.main()
