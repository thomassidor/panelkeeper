"""test-vm.sh's `fresh`, which empties its work directories: never one it didn't make."""

import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "test-vm.sh"


def fresh_function():
    text = SCRIPT.read_text(encoding="utf-8")
    marker = re.search(r"^marker=.*$", text, re.M).group(0)
    body = re.search(r"^fresh\(\) \{\n.*?^\}\n", text, re.M | re.S).group(0)
    return f'die() {{ echo "DIE: $*" >&2; exit 1; }}\n{marker}\n{body}'


class Pipes(unittest.TestCase):
    def test_no_check_depends_on_grep_q_in_a_pipe(self):
        # grep -q stops at the first match; what still writes to it fails, and pipefail reports that.
        text = SCRIPT.read_text(encoding="utf-8")
        self.assertIn("pipefail", text)
        self.assertEqual(re.findall(r"^[^#\n]*\| *grep -\w*q.*$", text, re.M), [])


@unittest.skipIf(os.name == "nt", "test-vm.sh runs in Linux or WSL")
@unittest.skipUnless(shutil.which("bash") and shutil.which("realpath"), "needs bash and realpath")
class Fresh(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        self.home = self.tmp / "home"
        self.home.mkdir()

    def fresh(self, path):
        return subprocess.run(
            ["bash", "-c", fresh_function() + '\nfresh "$1"', "bash", str(path)],
            env={**os.environ, "HOME": str(self.home)},
            capture_output=True,
            text=True,
        )

    def test_makes_a_new_directory_with_its_marker(self):
        d = self.tmp / "work"
        self.assertEqual(self.fresh(d).returncode, 0)
        self.assertTrue((d / ".panelkeeper-test-vm").exists())

    def test_empties_one_it_made(self):
        d = self.tmp / "work"
        self.fresh(d)
        (d / "disk.qcow2").write_text("x")
        self.assertEqual(self.fresh(d).returncode, 0)
        self.assertFalse((d / "disk.qcow2").exists())

    def test_empties_one_with_the_default_name(self):
        d = self.tmp / "panelkeeper-test-vm-saved"
        d.mkdir()
        (d / "disk.qcow2").write_text("x")
        self.assertEqual(self.fresh(d).returncode, 0)
        self.assertFalse((d / "disk.qcow2").exists())

    def test_leaves_anything_else(self):
        mine = self.tmp / "photos"
        mine.mkdir()
        (mine / "keep.jpg").write_text("x")
        for path in [mine, self.home, f"{self.home}/", "/", "/.", ""]:
            with self.subTest(path=path):
                r = self.fresh(path)
                self.assertNotEqual(r.returncode, 0)
                self.assertIn("DIE:", r.stderr)
        self.assertTrue((mine / "keep.jpg").exists())


if __name__ == "__main__":
    unittest.main()
