#!/usr/bin/env python3
"""Asks for a deliberate confirmation before the installer erases the disk.

Runs as the first early-command of the autoinstall, before anything touches a disk. It shows a
full-screen notice on its own virtual console and waits until someone holds a finger on the
touchscreen, or any key or mouse button, for a few seconds. Exit 0 = confirmed. Anything else
(no confirmation before the timeout, or this script failing) makes the early-command power the
machine off, so a stick booted by accident erases nothing.

Reads /dev/input/event* directly (no X, no libraries), so touch works on a tablet with no keyboard.
The power button doesn't count: on some machines holding it forces a power-off.
"""

import argparse
import fcntl
import glob
import os
import select
import struct
import sys
import textwrap
import time

EVENT = struct.Struct("llHHi")  # struct input_event on 64-bit Linux
EV_KEY = 1
KEY_POWER = 116
VT_ACTIVATE, VT_WAITACTIVE = 0x5606, 0x5607
SKIP_DISKS = ("loop", "ram", "sr", "zram", "fd", "md", "dm-", "nbd")
FONTS = (
    "/usr/share/consolefonts/Lat15-TerminusBold32x16.psf.gz",
    "/usr/share/consolefonts/Lat15-Terminus32x16.psf.gz",
    "/usr/share/consolefonts/Uni3-TerminusBold32x16.psf.gz",
)


def read(path):
    with open(path) as f:
        return f.read()


def external(sys_block, name):
    """True for disks that can be unplugged: USB sticks, memory cards and USB drives."""
    try:
        if read(os.path.join(sys_block, name, "removable")).strip() == "1":
            return True
    except OSError:
        pass
    # The kernel never marks an MMC disk removable, and a card reader built into the machine
    # (SDHCI, rtsx) isn't on USB, so an SD card in it looks internal. Its card type gives it away:
    # "SD" for a memory card, "MMC" for soldered-on eMMC.
    try:
        if read(os.path.join(sys_block, name, "device", "type")).strip() == "SD":
            return True
    except OSError:
        pass
    # A USB hard disk often says it isn't removable; its place in the device tree gives it away.
    return "/usb" in os.path.realpath(os.path.join(sys_block, name))


def target_disk(sys_block="/sys/block", mounts=None):
    """The disk the installer will erase: the largest internal one that isn't the install media.

    Returns (name, description), or None when there is no such disk. Removable and USB disks are
    never chosen, so an external drive left plugged in can't be erased by mistake.
    """
    if mounts is None:
        try:
            mounts = read("/proc/mounts")
        except OSError:
            mounts = ""
    media = set()
    for line in mounts.splitlines():
        parts = line.split()
        if len(parts) > 1 and parts[1] in ("/cdrom", "/run/pk-cidata") and parts[0].startswith("/dev/"):
            dev = os.path.basename(parts[0])
            media.add(dev.rstrip("0123456789").removesuffix("p") if dev[-1:].isdigit() else dev)
            media.add(dev)
    best = None
    for path in glob.glob(os.path.join(sys_block, "*")):
        name = os.path.basename(path)
        if name.startswith(SKIP_DISKS) or name in media or external(sys_block, name):
            continue
        try:
            size = int(read(os.path.join(path, "size"))) * 512
        except (OSError, ValueError):
            continue
        if size == 0:
            continue
        try:
            model = read(os.path.join(path, "device", "model")).strip()
        except OSError:
            model = ""
        if best is None or size > best[0]:
            best = (size, name, model or "Disk")
    if best is None:
        return None
    size, name, model = best
    return name, f"{model} ({round(size / 1e9)} GB, {name})"


def pin_disk(autoinstall, name):
    """Makes the installer erase exactly the disk that was shown, not the one it would pick."""
    import yaml  # here, so that a system without it says "Not confirmed" instead of crashing

    with open(autoinstall) as f:
        doc = yaml.safe_load(f)
    layout = doc.get("autoinstall", doc)["storage"]["layout"]
    layout["match"] = {"path": f"/dev/{name}"}
    with open(autoinstall, "w") as f:
        yaml.safe_dump(doc, f, sort_keys=False)


def countdown(remaining):
    """Seconds as m:ss, rounded up."""
    mins, secs = divmod(max(0, int(remaining + 0.999)), 60)
    return f"{mins}:{secs:02d}"


def problem_notice(headline, problem, remaining):
    lines = [textwrap.fill(line.strip(), 74) for line in problem.splitlines()]
    problem = textwrap.indent("\n".join(lines), "  ").strip()
    return (
        "\n  PANELKEEPER INSTALLER\n\n"
        f"  {headline}\n\n"
        f"  {problem}\n\n"
        "  Nothing was erased. Fix this, then start from the stick again.\n\n"
        f"  It powers off in {countdown(remaining)}.\n"
    )


class Screen:
    """A full-screen notice on its own virtual console (or a plain file in tests)."""

    def __init__(self, path, vt, serial):
        self.path, self.vt, self.serial = path, vt, serial
        self.previous_vt = None
        if vt:
            self.previous_vt = self._active_vt()
            os.system(f"for f in {' '.join(FONTS)}; do [ -e \"$f\" ] && setfont -C {path} \"$f\" 2>/dev/null && break; done")
            self._activate(vt)

    def _active_vt(self):
        try:
            with open("/sys/class/tty/tty0/active") as f:
                return int(f.read().strip().removeprefix("tty"))
        except (OSError, ValueError):
            return None

    def _activate(self, n):
        try:
            fd = os.open("/dev/tty0", os.O_RDWR | os.O_NOCTTY)
            try:
                fcntl.ioctl(fd, VT_ACTIVATE, n)
                fcntl.ioctl(fd, VT_WAITACTIVE, n)
            finally:
                os.close(fd)
        except OSError as e:
            log(f"can't switch to tty{n}: {e}")

    def show(self, text):
        try:
            with open(self.path, "a") as f:
                f.write("\033[2J\033[H\033[?25l" + text)
        except OSError as e:
            log(f"can't write the notice to {self.path}: {e}")

    def announce(self, line):
        """A line for the serial console too (headless machines, and the VM test watches it)."""
        log(line)
        if not self.serial:
            return
        try:
            fd = os.open(self.serial, os.O_WRONLY | os.O_APPEND | os.O_NOCTTY | os.O_NONBLOCK)
            try:
                os.write(fd, f"\r\npanelkeeper-confirm: {line}\r\n".encode())
            finally:
                os.close(fd)
        except OSError:
            pass  # most machines have no serial port

    def restore(self):
        if self.vt and self.previous_vt:
            self._activate(self.previous_vt)


def log(line):
    print(f"panelkeeper-confirm: {line}", flush=True)


def notice(disk, hold, remaining, status):
    return (
        "\n  PANELKEEPER INSTALLER\n\n"
        f"  This will ERASE EVERYTHING on {disk}\n"
        "  and install the Panelkeeper kiosk.\n\n"
        f"  To go ahead, hold a finger on the screen for {hold:g} seconds\n"
        "  (or hold down any key or mouse button).\n\n"
        f"  To cancel, do nothing: it powers off in {countdown(remaining)}.\n\n"
        f"  {status}\n"
    )


def wait_for_hold(devices, hold, timeout, screen, disk):
    """Returns True once any key/button/touch has been held down for `hold` seconds."""
    start = time.monotonic()
    open_fds = {}  # path -> fd
    buffers = {}  # fd -> bytes
    pressed = {}  # (fd, code) -> monotonic time of the press
    status = "Waiting…"
    last_scan = last_draw = -1.0
    while True:
        now = time.monotonic()
        remaining = timeout - (now - start)
        held = max((now - t for t in pressed.values()), default=0.0)
        if held >= hold:
            return True
        if remaining <= 0:
            return False
        if now - last_scan >= 0.2:
            last_scan = now
            for path in glob.glob(devices):
                if path not in open_fds:
                    try:
                        open_fds[path] = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
                        buffers[open_fds[path]] = b""
                    except OSError:
                        pass
        if pressed:
            status = f"Keep holding… {hold - held:.0f}"
        if now - last_draw >= 0.25:
            last_draw = now
            screen.show(notice(disk, hold, remaining, status))
        fds = list(open_fds.values())
        ready = select.select(fds, [], [], 0.05)[0] if fds else (time.sleep(0.05) or [])
        for fd in ready:
            try:
                data = os.read(fd, EVENT.size * 64)
            except BlockingIOError:
                continue
            except OSError:
                data = b""
            if not data:  # device gone (unplugged, or the writer closed)
                path = next(p for p, f in open_fds.items() if f == fd)
                del open_fds[path]
                buffers.pop(fd, None)
                pressed = {k: v for k, v in pressed.items() if k[0] != fd}
                os.close(fd)
                continue
            buf = buffers[fd] + data
            whole = len(buf) - len(buf) % EVENT.size
            for off in range(0, whole, EVENT.size):
                _, _, type_, code, value = EVENT.unpack_from(buf, off)
                if type_ != EV_KEY or code == KEY_POWER:
                    continue
                if value == 1:
                    pressed.setdefault((fd, code), time.monotonic())
                elif value == 0 and (fd, code) in pressed:
                    del pressed[(fd, code)]
                    if not pressed:
                        status = f"Released too early: hold for {hold:g} seconds."
            buffers[fd] = buf[whole:]


def refuse(screen, headline, problem, timeout):
    """Shows why nothing can be installed until the timeout; the caller then powers off."""
    end = time.monotonic() + min(timeout, 300)
    while (remaining := end - time.monotonic()) > 0:
        screen.show(problem_notice(headline, problem, remaining))
        time.sleep(min(1, remaining))
    return 1


def main():
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--hold", type=float, default=3.0, help="seconds to hold (default 3)")
    p.add_argument("--timeout", type=float, default=600.0, help="seconds before giving up (default 600)")
    p.add_argument("--devices", default="/dev/input/event*", help="input devices (glob)")
    p.add_argument("--tty", default="/dev/tty8", help="where to show the notice")
    p.add_argument("--no-vt", action="store_true", help="don't switch virtual consoles (tests)")
    p.add_argument("--serial", default="/dev/ttyS0", help="also announce here; '' for none")
    p.add_argument("--sys-block", default="/sys/block")
    p.add_argument("--autoinstall", default="/autoinstall.yaml",
                   help="the installer's settings, where the confirmed disk is pinned")
    p.add_argument("--problem", default="/run/pk-network-problem",
                   help="if this file has text, show it and don't offer to erase anything")
    a = p.parse_args()

    found = target_disk(a.sys_block)
    screen = Screen(a.tty, None if a.no_vt else int(a.tty.removeprefix("/dev/tty") or 8), a.serial)
    try:
        problem = read(a.problem).strip()
    except OSError:
        problem = ""
    if problem:
        screen.announce("not confirmed: no internet connection")
        return refuse(screen, "Can't install: no internet connection.", problem, a.timeout)
    if found is None:
        screen.announce("not confirmed: no internal disk")
        return refuse(screen, "Can't install: no internal disk found.",
                      "Panelkeeper installs on an internal disk only. Removable and USB disks "
                      "are never erased.", a.timeout)
    name, disk = found
    screen.announce(f"waiting for a {a.hold:g} s hold to erase {disk}")
    try:
        ok = wait_for_hold(a.devices, a.hold, a.timeout, screen, disk)
        if ok:
            pin_disk(a.autoinstall, name)
    except Exception as e:  # noqa: BLE001 - any failure means "not confirmed"
        log(f"failed: {e!r}")
        ok = False
    if ok:
        screen.show("\n  Confirmed. Installing: this takes 10–20 minutes.\n"
                    "  The computer powers off when it is done.\n")
        screen.announce(f"confirmed: /dev/{name}")
        time.sleep(0 if a.no_vt else 2)
        screen.restore()
        return 0
    screen.show("\n  Not confirmed: powering off. Nothing was erased.\n")
    screen.announce("not confirmed")
    time.sleep(0 if a.no_vt else 3)
    return 1


if __name__ == "__main__":
    sys.exit(main())
