#!/usr/bin/python3 -I
"""Installs Panelkeeper updates, as root (docs/04-agent-linux.md, Decision 18).

The agent runs unprivileged. It downloads an update and leaves two files in its own directory,
/var/lib/panelkeeper: update.tar.gz and update-request.json. panelkeeper-update.path sees the
request and runs `update.py apply`, which

  1. checks the signature against /opt/panelkeeper/update-key.pem, so nothing the agent (or the
     controller) does can install software that wasn't signed with the owner's own key
  2. unpacks it to /opt/panelkeeper/releases/<version>, replaces the system files it brings
     (its rootfs/), points /opt/panelkeeper/current at it and restarts agent and kiosk
  3. waits for the new agent to be accepted by the controller, and otherwise puts everything back

`update.py recover` runs at boot: if the tablet restarted during step 3 it puts everything back.

Only uses what Ubuntu itself installs (Python, openssl), so a broken agent or Node can't stop it.
"""

import base64
import contextlib
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import time
from pathlib import Path

VERSION = re.compile(r"[0-9A-Za-z][0-9A-Za-z._-]{0,63}")
MAX_PACKAGE = 1024 * 1024 * 1024
CONNECT_TIMEOUT_S = 60
KIOSK_SETTLE_S = 10
AGENT = "panelkeeper-agent.service"
KIOSK = "panelkeeper-kiosk.service"
POWER = "panelkeeper-power.service"
POWER_FILES = {f"etc/systemd/system/{POWER}", "opt/panelkeeper/lib/power.py"}
# The public key updates are checked against. Each release brings it in its rootfs.
KEY = "opt/panelkeeper/update-key.pem"


class UpdateError(Exception):
    """Something to tell the user."""


def log(message):
    print(message, flush=True)


class RolledBack(UpdateError):
    """Undone, with the reason already left for the agent to report."""


class System:
    """The commands the updater runs; replaced in tests."""

    def systemctl(self, *args):
        """Whether the command succeeded."""
        return subprocess.run(["systemctl", *args], check=False).returncode == 0

    def restarts(self, unit):
        """How often systemd restarted a unit by itself since it was last (re)started."""
        out = subprocess.run(
            ["systemctl", "show", "-P", "NRestarts", unit],
            check=False, capture_output=True, text=True,
        ).stdout.strip()
        return int(out) if out.isdigit() else 0

    def reload_udev(self):
        subprocess.run(["udevadm", "control", "--reload"], check=False)
        # Apply the input rules (who may read the touchscreen) to the devices there now, before
        # the agent restarts. The other rules only act when a device is added.
        subprocess.run(
            ["udevadm", "trigger", "--action=change", "--subsystem-match=input"], check=False
        )
        subprocess.run(["udevadm", "settle", "--timeout=10"], check=False)

    def free_bytes(self, path):
        return shutil.disk_usage(path).free

    def monotonic(self):
        return time.monotonic()

    def sleep(self, seconds):
        time.sleep(seconds)


class Updater:
    def __init__(self, root="/", system=None):
        self.root = Path(root)
        self.system = system or System()
        self.opt = self.root / "opt/panelkeeper"
        self.releases = self.opt / "releases"
        self.current = self.opt / "current"
        self.key = self.opt / "update-key.pem"
        # The agent's directory: it can put anything here.
        self.agent = self.root / "var/lib/panelkeeper"
        # Ours; the agent may read it.
        self.own = self.root / "var/lib/panelkeeper-updater"
        self.trial_file = self.own / "trial.json"
        self.backup = self.own / "backup"
        self.package = self.own / "update.tar.gz"
        self.kiosk_restarts = 0

    # ------------------------------------------------------------------ what systemd runs

    def apply(self):
        """Installs the requested update. False if there was none or it failed."""
        self.own.mkdir(mode=0o755, parents=True, exist_ok=True)
        self.recover(restart=True)
        version = ""
        try:
            try:
                request = self.take_request()
            except UpdateError:
                self.discard_download()
                raise
            if request is None:
                self.discard_download()
                return False
            version = request["version"]
            log(f"update to {version} requested")
            try:
                self.receive(request)
            finally:
                # Ours is checked, or refused. Not at the end: by then the agent may have
                # downloaded the next update.
                self.discard_download()
            release = self.unpack(version)
            self.install(release)
        except RolledBack as err:
            log(f"update failed: {err}")
            return False
        except UpdateError as err:
            self.fail(version, str(err))
            return False
        except Exception as err:  # noqa: BLE001 - whatever it was, the tablet must keep working
            self.fail(version, f"{type(err).__name__}: {err}")
            return False
        finally:
            self.package.unlink(missing_ok=True)
        log(f"{version} works; update finished")
        return True

    def recover(self, restart=False):
        """Undoes an update that was still being tried, e.g. when the tablet lost power."""
        trial = self.read_trial()
        if trial is not None:
            self.roll_back(trial, "the tablet restarted while trying it", restart)
            if not restart:  # at boot; `apply` may be about to install the next one
                self.package.unlink(missing_ok=True)
                self.discard_download()

    def discard_download(self):
        (self.agent / "update.tar.gz").unlink(missing_ok=True)

    # ------------------------------------------------------------------ the request

    def take_request(self):
        """Reads and removes the agent's request. Its contents are only hints until verified."""
        path = self.agent / "update-request.json"
        try:
            with self.open_untrusted(path) as f:
                data = f.read(65536)
        except FileNotFoundError:
            return None
        finally:
            path.unlink(missing_ok=True)  # or systemd would start us again
        try:
            request = json.loads(data)
            ok = isinstance(request, dict) and all(
                isinstance(request.get(k), str) for k in ("version", "sha256", "signature")
            )
        except ValueError:
            ok = False
        if not ok or not VERSION.fullmatch(request["version"]):
            raise UpdateError("bad update request")
        return request

    @staticmethod
    def open_untrusted(path):
        """Opens a regular file in the agent's directory, never through a link."""
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        except FileNotFoundError:
            raise
        except OSError as err:
            raise UpdateError(f"can't read {path.name}: {err.strerror}") from err
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            raise UpdateError(f"{path.name} is not a file")
        return os.fdopen(fd, "rb")

    def receive(self, request):
        """Copies the package where the agent can't change it any more, and verifies the copy."""
        digest = hashlib.sha256()
        size = 0
        try:
            source = self.open_untrusted(self.agent / "update.tar.gz")
        except FileNotFoundError:
            raise UpdateError("the downloaded update is missing") from None
        with source, open_private(self.package) as copy:
            while chunk := source.read(1024 * 1024):
                size += len(chunk)
                if size > MAX_PACKAGE:
                    raise UpdateError("the update is too large")
                digest.update(chunk)
                copy.write(chunk)
        if digest.hexdigest() != request["sha256"]:
            raise UpdateError("the download is damaged")
        if not self.signed(digest.digest(), request["signature"]):
            raise UpdateError("the signature is not right")

    def signed(self, digest, signature):
        try:
            raw = base64.b64decode(signature, validate=True)
        except ValueError:
            return False
        digest_file, signature_file = self.own / "digest", self.own / "signature"
        try:
            digest_file.write_bytes(digest)
            signature_file.write_bytes(raw)
            result = subprocess.run(
                ["openssl", "pkeyutl", "-verify", "-pubin", "-inkey", self.key, "-rawin",
                 "-in", digest_file, "-sigfile", signature_file],
                check=False, capture_output=True,
            )
        finally:
            digest_file.unlink(missing_ok=True)
            signature_file.unlink(missing_ok=True)
        return result.returncode == 0

    # ------------------------------------------------------------------ unpacking

    def unpack(self, version):
        """Unpacks the verified package to releases/<version>."""
        release = self.releases / version
        if self.current.exists() and self.current.resolve() == release.resolve():
            raise UpdateError(f"{version} is already installed")
        if self.system.free_bytes(self.opt) < 600 * 1024 * 1024:
            raise UpdateError("not enough free space")
        partial = self.releases / f".{version}.partial"
        shutil.rmtree(partial, ignore_errors=True)
        try:
            with tarfile.open(self.package, "r:gz") as tar:
                # "data" refuses links and paths that lead outside, and makes root the owner.
                tar.extractall(partial, filter="data")
            for name in ("agent.mjs", "node", "VERSION"):
                if not (partial / name).is_file():
                    raise UpdateError(f"the update has no {name}")
            # Its system files replace the tablet's, key included: without one, no later update
            # could be checked, so the tablet could never be updated again. A package without
            # rootfs/ at all would remove every system file, so it needs the key too.
            if not (partial / "rootfs" / KEY).is_file():
                raise UpdateError("the update has no update key")
            inside = (partial / "VERSION").read_text().strip()
            if inside != version:
                raise UpdateError(f"the update is {inside}, not {version}")
            # Built on Windows, where files carry no modes.
            for path in [partial, *partial.rglob("*")]:
                path.chmod(0o755 if path.is_dir() else file_mode(path))
            (partial / "node").chmod(0o755)
            self.check_updater(partial)
            shutil.rmtree(release, ignore_errors=True)  # an earlier attempt
            partial.rename(release)
        finally:
            shutil.rmtree(partial, ignore_errors=True)
        return release

    def check_updater(self, release):
        """A broken updater could never be updated again, so don't install one."""
        script = release / "rootfs/opt/panelkeeper/lib/update.py"
        if script.exists():
            result = subprocess.run(
                [sys.executable, "-I", script, "self-test"],
                check=False, capture_output=True, timeout=30,
            )
            if result.returncode != 0:
                raise UpdateError("the updater in it doesn't work")

    # ------------------------------------------------------------------ installing

    def install(self, release):
        """Switches to a release, and back again if it doesn't work."""
        old = self.current.resolve()
        trial = self.plan(release, old)
        write_json(self.trial_file, trial)  # from here on, `recover` can undo it
        try:
            self.switch(release, trial)
            self.wait_until_it_works(release.name, trial)
        except Exception as err:
            message = str(err) if isinstance(err, UpdateError) else f"{type(err).__name__}: {err}"
            self.roll_back(trial, message, restart=True)
            raise RolledBack(message) from err
        write_json(self.own / "result.json", self.result(release.name, None))
        self.trial_file.unlink()
        sync_dir(self.own)
        shutil.rmtree(self.backup, ignore_errors=True)
        self.prune(keep={release, old})

    def plan(self, release, old):
        """Backs up every system file the release changes; returns what to undo."""
        new_files, old_files = system_files(release), system_files(old)
        changed = [
            rel for rel, src in sorted(new_files.items())
            if not same_file(src, self.root / rel)
        ]
        removed = [
            rel for rel in sorted(old_files.keys() - new_files.keys())
            if (self.root / rel).is_file()
        ]
        # Removing a unit disables (and mostly stops) it; going back must undo that too.
        units = [Path(rel).name for rel in removed if is_unit(rel)]
        shutil.rmtree(self.backup, ignore_errors=True)
        self.backup.mkdir(mode=0o700)
        existed = []
        for rel in changed + removed:
            if (self.root / rel).is_file():
                existed.append(rel)
                (self.backup / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(self.root / rel, self.backup / rel)
        os.sync()
        return {
            "version": release.name,
            "old": old.name,
            "changed": changed,
            "removed": removed,
            "existed": existed,
            "kiosk": self.system.systemctl("is-active", "--quiet", KIOSK),
            "enabled": [u for u in units if self.system.systemctl("is-enabled", "--quiet", u)],
            "active": [
                u for u in units
                if stops(u) and self.system.systemctl("is-active", "--quiet", u)
            ],
        }

    def switch(self, release, trial):
        new_files = system_files(release)
        for rel in trial["changed"]:
            log(f"installing /{rel}")
            put_file(new_files[rel], self.root / rel)
        for rel in trial["removed"]:
            log(f"removing /{rel}")
            self.remove_system_file(rel)
        self.point_current_at(release.name)
        os.sync()
        self.reload(trial)
        for rel in trial["changed"]:
            if rel not in trial["existed"] and is_unit(rel):
                # A path or timer unit must run right away; services start below or at boot.
                now = [] if rel.endswith(".service") else ["--now"]
                self.system.systemctl("enable", *now, Path(rel).name)
        (self.agent / "running.json").unlink(missing_ok=True)
        self.restart(trial)

    def restart(self, trial):
        if not self.system.systemctl("restart", AGENT):
            raise UpdateError("the agent didn't start")
        if self.restarts_kiosk(trial) and not self.system.systemctl("restart", KIOSK):
            raise UpdateError("the kiosk didn't start")
        self.kiosk_restarts = self.system.restarts(KIOSK)

    @staticmethod
    def restarts_kiosk(trial):
        return trial["kiosk"] and bool(trial["changed"] or trial["removed"])

    def wait_until_it_works(self, version, trial):
        """The new agent must be let in by the controller, and the kiosk must stay up."""
        started = self.system.monotonic()
        while not self.is_running(version):
            if self.system.monotonic() - started > CONNECT_TIMEOUT_S:
                raise UpdateError(
                    f"it didn't connect to the controller within {CONNECT_TIMEOUT_S} seconds"
                )
            self.system.sleep(1)
        log(f"{version} connected to the controller")
        if self.restarts_kiosk(trial):
            left = KIOSK_SETTLE_S - (self.system.monotonic() - started)
            if left > 0:
                self.system.sleep(left)
            if self.system.restarts(KIOSK) > self.kiosk_restarts or not self.system.systemctl(
                "is-active", "--quiet", KIOSK
            ):
                raise UpdateError("the kiosk doesn't start with it")

    def is_running(self, version):
        """Whether the agent says the controller accepted it, as this version."""
        try:
            with self.open_untrusted(self.agent / "running.json") as f:
                return json.loads(f.read(65536)).get("version") == version
        except (OSError, ValueError, AttributeError, UpdateError):
            return False

    # ------------------------------------------------------------------ going back

    def roll_back(self, trial, why, restart):
        log(f"going back to {trial['old']}: {why}")
        for rel in trial["changed"] + trial["removed"]:
            if rel in trial["existed"]:
                if (self.backup / rel).is_file():
                    put_file(self.backup / rel, self.root / rel)
            else:
                self.remove_system_file(rel)
        self.point_current_at(trial["old"])
        os.sync()
        self.reload(trial)
        # Units the release dropped were disabled and stopped. (A trial written by an older
        # updater doesn't list them.) --no-block: at boot `recover` runs before the agent and
        # the kiosk, so waiting for a unit ordered after it would never end.
        for unit in trial.get("enabled", []):
            self.system.systemctl("enable", unit)
        for unit in trial.get("active", []):
            self.system.systemctl("start", "--no-block", unit)
        # Before the restart: the old agent reports it when it connects.
        write_json(self.own / "result.json", self.result(trial["version"], why))
        self.trial_file.unlink(missing_ok=True)
        sync_dir(self.own)
        shutil.rmtree(self.backup, ignore_errors=True)
        shutil.rmtree(self.releases / trial["version"], ignore_errors=True)
        if restart:
            with contextlib.suppress(UpdateError):
                self.restart(trial)

    def read_trial(self):
        try:
            return json.loads(self.trial_file.read_text())
        except FileNotFoundError:
            return None

    def fail(self, version, error):
        log(f"update failed: {error}")
        write_json(self.own / "result.json", self.result(version, error))

    @staticmethod
    def result(version, error):
        return {"id": str(time.time_ns()), "version": version, "ok": error is None, "error": error}

    # ------------------------------------------------------------------ pieces

    def point_current_at(self, name):
        link = self.opt / ".current.new"
        link.unlink(missing_ok=True)
        link.symlink_to(f"releases/{name}")
        link.replace(self.current)
        sync_dir(self.opt)

    def remove_system_file(self, rel):
        path = self.root / rel
        if is_unit(rel) and path.is_file():
            now = ["--now"] if stops(path.name) else []
            self.system.systemctl("disable", *now, path.name)
        path.unlink(missing_ok=True)

    def reload(self, trial):
        touched = trial["changed"] + trial["removed"]
        if any(rel.startswith("etc/systemd/system/") for rel in touched):
            self.system.systemctl("daemon-reload")
        if any(rel.startswith("etc/udev/") for rel in touched):
            self.system.reload_udev()
        if POWER_FILES.intersection(touched):
            self.system.systemctl("try-restart", POWER)  # if it runs at all

    def prune(self, keep):
        """Keeps the running release and the one before it."""
        keep = {path.resolve() for path in keep}
        for path in self.releases.iterdir():
            if path.is_dir() and not path.is_symlink() and path.resolve() not in keep:
                shutil.rmtree(path, ignore_errors=True)


def system_files(release):
    """{"etc/…": path in the release} for the system files a release brings."""
    top = release / "rootfs"
    return {str(p.relative_to(top)): p for p in top.rglob("*") if p.is_file()}


def is_unit(rel):
    return re.fullmatch(r"etc/systemd/system/[^/]+\.(service|path|timer|socket)", rel) is not None


def stops(unit):
    """Whether removing a unit stops it. Never the updater's own units: that could be us."""
    return not unit.startswith("panelkeeper-update")


def file_mode(path):
    """Scripts are executable; nothing else is."""
    with open(path, "rb") as f:
        return 0o755 if f.read(2) == b"#!" else 0o644


def same_file(src, dst):
    if dst.is_symlink() or not dst.is_file():
        return False
    return (
        stat.S_IMODE(dst.stat().st_mode) == file_mode(src)
        and src.read_bytes() == dst.read_bytes()
    )


def put_file(src, dst):
    """Replaces a file in one step, so nothing ever sees half of it."""
    dst.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
    tmp = dst.with_name(f".{dst.name}.pk-new")
    tmp.unlink(missing_ok=True)
    shutil.copyfile(src, tmp)
    tmp.chmod(file_mode(src))
    with open(tmp, "rb") as f:
        os.fsync(f.fileno())
    tmp.replace(dst)


def open_private(path):
    path.unlink(missing_ok=True)
    return os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb")


def write_json(path, value):
    tmp = path.with_name(f"{path.name}.tmp")
    with open(tmp, "w") as f:
        json.dump(value, f)
        f.flush()
        os.fsync(f.fileno())
    tmp.chmod(0o644)
    tmp.replace(path)
    sync_dir(path.parent)


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def main(argv):
    if argv == ["apply"]:
        Updater().apply()
        return 0  # the outcome is in result.json; a failed unit would only confuse
    if argv == ["recover"]:
        Updater().recover()
        return 0
    if argv == ["self-test"]:
        return 0
    print("usage: update.py apply | recover | self-test", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
