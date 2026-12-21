"""Thin wrapper over the adb command line."""

import shlex
import subprocess


class AdbError(RuntimeError):
    pass


class Adb:
    def __init__(self, serial=None):
        self.serial = serial

    def _base(self):
        return ["adb"] + (["-s", self.serial] if self.serial else [])

    def run(self, args, timeout=120, check=True, input_bytes=None):
        result = subprocess.run(
            self._base() + list(args),
            input=input_bytes,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
        )
        if check and result.returncode != 0:
            raise AdbError(
                "adb {} failed ({}): {}".format(
                    " ".join(args), result.returncode, result.stderr.decode(errors="replace").strip()
                )
            )
        return result

    def shell(self, command, timeout=120, check=False, input_bytes=None):
        """Runs a shell command on the device and returns its stdout as text."""
        result = self.run(["shell", command], timeout=timeout, check=check, input_bytes=input_bytes)
        return result.stdout.decode(errors="replace")

    def exec_out(self, command, timeout=60):
        return self.run(["exec-out", command], timeout=timeout).stdout

    def pull(self, remote, local, timeout=300):
        self.run(["pull", remote, local], timeout=timeout)

    # ---- device helpers -------------------------------------------------

    @staticmethod
    def devices():
        out = subprocess.run(["adb", "devices", "-l"], stdout=subprocess.PIPE).stdout.decode()
        devices = []
        for line in out.splitlines()[1:]:
            parts = line.split()
            if len(parts) >= 2 and parts[1] == "device":
                info = dict(p.split(":", 1) for p in parts[2:] if ":" in p)
                devices.append({"serial": parts[0], "model": info.get("model", "?")})
        return devices

    def prop(self, name):
        return self.shell("getprop " + name).strip()

    def screen_size(self):
        out = self.shell("wm size")
        size = None
        for line in out.splitlines():
            if ":" in line and "x" in line:
                w, h = line.split(":", 1)[1].strip().split("x")
                size = (int(w), int(h))  # "Override size" comes last and wins
        return size or (1080, 1920)

    def pidof(self, package):
        out = self.shell("pidof " + package).strip().split()
        return int(out[0]) if out else None

    def quote(self, value):
        return shlex.quote(value)
