"""Runs a scenario on a device and collects the load measurements."""

import datetime
import json
import os
import re
import sys
import time

from . import VERSION, parsers, perfetto
from .adb import Adb


def log(message):
    print("[devcheck] " + message, flush=True)


class ScenarioError(RuntimeError):
    pass


class Runner:
    def __init__(self, adb, package, scenario, out_dir, interactive=True, compile_mode=None):
        self.adb = adb
        self.package = package
        self.scenario = scenario
        self.out_dir = out_dir
        self.interactive = interactive
        self.compile_mode = compile_mode
        self.width, self.height = adb.screen_size()
        self.component = None
        self._launch_seen = False

    # ------------------------------------------------------------ setup

    def _resolve_component(self):
        out = self.adb.shell("cmd package resolve-activity --brief " + self.package).strip().splitlines()
        component = out[-1].strip() if out else ""
        if "/" not in component:
            raise ScenarioError("App {} is not installed or has no launcher activity".format(self.package))
        return component

    def _device_info(self):
        return {
            "serial": self.adb.serial or os.environ.get("ANDROID_SERIAL") or "",
            "model": self.adb.prop("ro.product.model"),
            "manufacturer": self.adb.prop("ro.product.manufacturer"),
            "sdk": self.adb.prop("ro.build.version.sdk"),
            "release": self.adb.prop("ro.build.version.release"),
            "abi": self.adb.prop("ro.product.cpu.abi"),
            "emulator": self.adb.prop("ro.kernel.qemu") == "1" or "emu" in self.adb.prop("ro.product.device"),
            "screen": "{}x{}".format(self.width, self.height),
        }

    def _app_info(self):
        return parsers.parse_package_info(
            self.adb.shell("dumpsys package " + self.package),
            self.adb.shell("dumpsys package dexopt"),
            self.package,
        )

    # ------------------------------------------------------------ steps

    def _point(self, value, axis):
        size = self.width if axis == 0 else self.height
        return int(value * size) if isinstance(value, float) and value <= 1.0 else int(value)

    def _xy(self, pair):
        return self._point(pair[0], 0), self._point(pair[1], 1)

    def _launch_result(self, text, label):
        result = parsers.parse_am_start(text)
        result["label"] = label
        if result.get("error") or result.get("status") not in (None, "ok"):
            raise ScenarioError("launch failed: " + text.strip())
        return result

    def _find_node(self, text=None, desc=None, resource_id=None):
        self.adb.shell("uiautomator dump /sdcard/devcheck-ui.xml", timeout=30)
        xml = self.adb.shell("cat /sdcard/devcheck-ui.xml")
        for node in re.findall(r"<node [^>]*>", xml):
            attrs = dict(re.findall(r'([\w-]+)="([^"]*)"', node))
            if text is not None and text.lower() not in attrs.get("text", "").lower():
                continue
            if desc is not None and desc.lower() not in attrs.get("content-desc", "").lower():
                continue
            if resource_id is not None and not attrs.get("resource-id", "").endswith(resource_id):
                continue
            bounds = re.findall(r"\d+", attrs.get("bounds", ""))
            if len(bounds) == 4:
                x1, y1, x2, y2 = map(int, bounds)
                return (x1 + x2) // 2, (y1 + y2) // 2
        return None

    def _wait_node(self, step):
        deadline = time.time() + step.get("timeout_ms", 10000) / 1000.0
        while True:
            point = self._find_node(step.get("text"), step.get("desc"), step.get("id"))
            if point or time.time() > deadline:
                return point
            time.sleep(0.5)

    def _resumed_activity(self):
        out = self.adb.shell("dumpsys activity activities")
        match = re.search(r"(?:topResumedActivity|mResumedActivity)[^\n]*? (\S+/\S+)", out)
        return match.group(1) if match else ""

    def run_step(self, step, iteration):
        action = step["action"]
        record = {"action": action, "label": step.get("label") or step.get("name") or ""}
        started = time.time()
        try:
            if action == "launch":
                out = self.adb.shell("am start-activity -W -n " + self.component, timeout=90)
                record["launch"] = self._launch_result(out, step.get("label", "launch"))
            elif action == "deeplink":
                out = self.adb.shell(
                    "am start -W -a android.intent.action.VIEW -d {} {}".format(
                        self.adb.quote(step["uri"]), self.package),
                    timeout=90,
                )
                record["launch"] = self._launch_result(out, step.get("label", step["uri"]))
            elif action == "intent":
                out = self.adb.shell("am start -W " + step["args"], timeout=90)
                record["launch"] = self._launch_result(out, step.get("label", "intent"))
            elif action == "wait":
                time.sleep(step.get("ms", 1000) / 1000.0)
            elif action == "tap":
                x, y = self._xy(step["at"])
                self.adb.shell("input tap {} {}".format(x, y))
            elif action == "tap_text":
                point = self._wait_node(step)
                if not point:
                    raise ScenarioError("element not found: " + json.dumps(step, ensure_ascii=False))
                self.adb.shell("input tap {} {}".format(*point))
            elif action == "wait_for":
                if "activity" in step:
                    deadline = time.time() + step.get("timeout_ms", 15000) / 1000.0
                    while step["activity"] not in self._resumed_activity():
                        if time.time() > deadline:
                            raise ScenarioError("activity not resumed: " + step["activity"])
                        time.sleep(0.3)
                elif not self._wait_node(step):
                    raise ScenarioError("element not shown: " + json.dumps(step, ensure_ascii=False))
            elif action in ("swipe", "scroll"):
                if action == "scroll":
                    down = step.get("direction", "down") == "down"
                    start, end = ((0.5, 0.75), (0.5, 0.3)) if down else ((0.5, 0.3), (0.5, 0.75))
                else:
                    start, end = step["from"], step["to"]
                (x1, y1), (x2, y2) = self._xy(start), self._xy(end)
                for _ in range(step.get("repeat", 1)):
                    self.adb.shell("input swipe {} {} {} {} {}".format(x1, y1, x2, y2, step.get("ms", 250)))
                    time.sleep(step.get("pause_ms", 400) / 1000.0)
            elif action == "text":
                self.adb.shell("input text " + self.adb.quote(step["value"].replace(" ", "%s")))
            elif action == "key":
                code = str(step["code"])
                self.adb.shell("input keyevent " + (code if code.isdigit() else "KEYCODE_" + code.upper()))
            elif action == "back":
                self.adb.shell("input keyevent KEYCODE_BACK")
            elif action == "screenshot":
                if iteration.get("screenshots") is not None:
                    name = re.sub(r"[^\w-]", "_", step.get("name", "shot"))
                    file_name = "{}-{}.png".format(iteration["tag"], name)
                    with open(os.path.join(self.out_dir, file_name), "wb") as handle:
                        handle.write(self.adb.exec_out("screencap -p"))
                    iteration["screenshots"].append({"name": step.get("name", name), "file": file_name})
            elif action == "pause":
                message = step.get("message", "Continue the flow on the device")
                continue_file = os.environ.get("DEVCHECK_CONTINUE_FILE")
                if continue_file:
                    # driven by the DevCheck app: it shows the message and creates the file on "Continue"
                    if os.path.exists(continue_file):
                        os.remove(continue_file)
                    print("[devcheck] PAUSE: " + message, flush=True)
                    deadline = time.time() + step.get("timeout_s", 900)
                    while not os.path.exists(continue_file):
                        if time.time() > deadline:
                            raise ScenarioError("pause timed out: " + message)
                        time.sleep(0.3)
                    os.remove(continue_file)
                    print("[devcheck] RESUMED", flush=True)
                elif self.interactive and sys.stdin.isatty():
                    input("[devcheck] {}  ->  press Enter to continue ".format(message))
                else:
                    log("pause skipped (non-interactive): " + message)
                    time.sleep(step.get("fallback_ms", 0) / 1000.0)
            elif action == "shell":
                record["output"] = self.adb.shell(step["cmd"], timeout=step.get("timeout_s", 60)).strip()[:2000]
            else:
                raise ScenarioError("unknown action: " + action)
        except Exception as error:  # keep going: a failed step is reported, not fatal
            record["error"] = str(error)
            log("  step '{}' failed: {}".format(action, error))
        record["ms"] = int((time.time() - started) * 1000)
        return record

    # ------------------------------------------------------------ iteration

    def _iteration(self, index, kind, steps, traced=False, screenshots=False):
        tag = "{}{}".format(kind, index)
        cold = self.scenario.get("mode", "cold") == "cold"
        iteration = {"index": index, "kind": kind, "tag": tag, "traced": traced,
                     "screenshots": [] if screenshots else None}
        if cold:
            self.adb.shell("am force-stop " + self.package)
            time.sleep(0.5)
        else:
            self.adb.shell("dumpsys gfxinfo {} reset".format(self.package))
        self.adb.shell("logcat -c")

        session = None
        if traced:
            session = perfetto.PerfettoSession(self.adb, self.package, self.scenario.get("trace_max_ms", 90000))
            try:
                session.start()
            except Exception as error:
                iteration["traceError"] = str(error)
                session = None

        iteration["steps"] = [self.run_step(step, iteration) for step in steps]
        launches = [s["launch"] for s in iteration["steps"] if "launch" in s]
        iteration["launches"] = launches
        first_launch = next((l for l in launches if l.get("totalTime") is not None), None)
        iteration["startup"] = first_launch

        pid = self.adb.pidof(self.package)
        iteration["pid"] = pid
        thread_names = {}
        if pid:
            thread_names = parsers.parse_threads(self.adb.shell("ps -T -p {} -o TID,CMD".format(pid)))
            iteration["frames"] = parsers.parse_gfxinfo(self.adb.shell("dumpsys gfxinfo " + self.package))
            iteration["memory"] = parsers.parse_meminfo(self.adb.shell("dumpsys meminfo " + self.package))
        else:
            iteration["error"] = "app process is not running at the end of the iteration"

        logcat = self.adb.run(["logcat", "-d", "-v", "threadtime"], timeout=60, check=False).stdout
        iteration["logcat"] = parsers.parse_logcat(logcat.decode(errors="replace"), self.package, [pid] if pid else [])

        if session:
            trace_file = "{}.perfetto-trace".format(tag)
            try:
                session.stop(os.path.join(self.out_dir, trace_file))
                iteration["traceFile"] = trace_file
                if pid:
                    iteration["trace"] = perfetto.analyze(os.path.join(self.out_dir, trace_file), pid, thread_names)
            except Exception as error:
                iteration["traceError"] = str(error)
        if iteration["screenshots"] is None:
            del iteration["screenshots"]
        return iteration

    # ------------------------------------------------------------ run

    def run(self, label):
        os.makedirs(self.out_dir, exist_ok=True)
        self.component = self._resolve_component()
        self.adb.run(["logcat", "-G", "16M"], check=False)

        if self.compile_mode:
            log("compiling app with filter '{}' (simulates install state)".format(self.compile_mode))
            if self.compile_mode == "reset":
                self.adb.shell("cmd package compile --reset " + self.package, timeout=600)
            else:
                self.adb.shell("cmd package compile -f -m {} {}".format(self.compile_mode, self.package),
                               timeout=600)

        result = {
            "tool": "devcheck",
            "version": VERSION,
            "label": label,
            "createdAt": datetime.datetime.now().isoformat(timespec="seconds"),
            "scenario": self.scenario,
            "device": self._device_info(),
            "app": self._app_info(),
            "iterations": [],
        }
        result["app"]["launcher"] = self.component

        steps = self.scenario["steps"]
        setup = self.scenario.get("setup") or []
        if setup:
            log("setup: {} step(s)".format(len(setup)))
            holder = {"tag": "setup", "screenshots": None}
            result["setup"] = [self.run_step(step, holder) for step in setup]

        for index in range(1, self.scenario.get("warmup", 1) + 1):
            log("warm-up run {}".format(index))
            self._iteration(index, "warmup", steps)

        count = self.scenario.get("iterations", 5)
        for index in range(1, count + 1):
            log("measured run {}/{}".format(index, count))
            iteration = self._iteration(index, "run", steps, screenshots=index == 1)
            result["iterations"].append(iteration)
            startup = iteration.get("startup") or {}
            frames = iteration.get("frames") or {}
            log("  startup {} ms ({}), janky {}%, PSS {} MB".format(
                startup.get("totalTime", "-"), startup.get("launchState", "-"),
                frames.get("jankyPct", "-"),
                round((iteration.get("memory") or {}).get("totalPssKb", 0) / 1024.0, 1)))

        if self.scenario.get("trace", True):
            log("traced run (Perfetto, not counted in the numbers)")
            result["tracedRun"] = self._iteration(1, "trace", steps, traced=True)

        result["app"].update({k: v for k, v in self._app_info().items() if k == "compilerFilter"})
        path = os.path.join(self.out_dir, "run.json")
        with open(path, "w") as handle:
            json.dump(result, handle, indent=1, ensure_ascii=False)
        log("results: " + path)
        return path


def load_scenario(path):
    with open(path) as handle:
        scenario = json.load(handle)
    if not scenario.get("steps"):
        raise ScenarioError("scenario has no steps: " + path)
    scenario.setdefault("name", os.path.splitext(os.path.basename(path))[0])
    return scenario


def make_out_dir(base, label):
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    safe = re.sub(r"[^\w.-]", "_", label)
    return os.path.join(base, "{}-{}".format(stamp, safe))


__all__ = ["Adb", "Runner", "load_scenario", "make_out_dir"]
