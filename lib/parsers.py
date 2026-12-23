"""Parsers for adb / dumpsys / logcat text output."""

import re

# ---------------------------------------------------------------- am start -W

def parse_am_start(text):
    """`am start -W` output -> {launchState, totalTime, waitTime, activity, status}."""
    result = {}
    for line in text.splitlines():
        if ":" not in line:
            continue
        key, value = [part.strip() for part in line.split(":", 1)]
        if key == "LaunchState":
            result["launchState"] = value
        elif key == "TotalTime" and value.isdigit():
            result["totalTime"] = int(value)
        elif key == "WaitTime" and value.isdigit():
            result["waitTime"] = int(value)
        elif key == "Activity":
            result["activity"] = value
        elif key == "Status":
            result["status"] = value
    if "Error" in text:
        result["error"] = text.strip().splitlines()[-1]
    if result.get("launchState", "").startswith("UNKNOWN") or result.get("totalTime") == 0:
        # the intent went to an activity already on screen (onNewIntent): nothing was launched
        result.pop("totalTime", None)
        result.pop("waitTime", None)
        result["launchState"] = "NONE"
    return result


def parse_duration_ms(text):
    """'+4s912ms', '+912ms', '+1m2s3ms' -> milliseconds."""
    total = 0
    for amount, unit in re.findall(r"(\d+)(ms|m|s)", text):
        total += int(amount) * {"ms": 1, "s": 1000, "m": 60000}[unit]
    return total


# ---------------------------------------------------------------- gfxinfo

_GFX_KEYS = {
    "Total frames rendered": "totalFrames",
    "Number Missed Vsync": "missedVsync",
    "Number High input latency": "highInputLatency",
    "Number Slow UI thread": "slowUiThread",
    "Number Slow bitmap uploads": "slowBitmapUploads",
    "Number Slow issue draw commands": "slowDrawCommands",
    "Number Frame deadline missed": "deadlineMissed",
}


def parse_gfxinfo(text):
    frames = {}
    for line in text.splitlines():
        line = line.strip()
        match = re.match(r"Janky frames: (\d+) \(([\d.]+)%\)", line)
        if match:
            frames["jankyFrames"] = int(match.group(1))
            frames["jankyPct"] = float(match.group(2))
            continue
        match = re.match(r"(50|90|95|99)th percentile: (\d+)ms", line)
        if match:
            frames["p" + match.group(1)] = int(match.group(2))
            continue
        if line.startswith("HISTOGRAM:") and "histogram" not in frames:
            frames["histogram"] = [
                [int(ms), int(count)] for ms, count in re.findall(r"(\d+)ms=(\d+)", line)
            ]
            continue
        if ":" in line:
            key, value = [part.strip() for part in line.split(":", 1)]
            if key in _GFX_KEYS and value.split(" ")[0].isdigit():
                frames[_GFX_KEYS[key]] = int(value.split(" ")[0])
    if frames.get("histogram"):
        # frames slower than 700 ms are "frozen" in Android vitals terms
        frames["frozenFrames"] = sum(c for ms, c in frames["histogram"] if ms >= 700)
    return frames


# ---------------------------------------------------------------- meminfo

_MEM_KEYS = {
    "Java Heap": "javaHeapKb",
    "Native Heap": "nativeHeapKb",
    "Code": "codeKb",
    "Stack": "stackKb",
    "Graphics": "graphicsKb",
    "Private Other": "privateOtherKb",
    "System": "systemKb",
}


def parse_meminfo(text):
    memory = {}
    summary = text.split("App Summary", 1)
    if len(summary) < 2:
        return memory
    for line in summary[1].splitlines():
        match = re.match(r"\s*([A-Za-z ]+):\s+(\d+)", line)
        if match and match.group(1).strip() in _MEM_KEYS:
            memory[_MEM_KEYS[match.group(1).strip()]] = int(match.group(2))
        match = re.search(r"TOTAL PSS:\s+(\d+)", line)
        if match:
            memory["totalPssKb"] = int(match.group(1))
        match = re.search(r"TOTAL RSS:\s+(\d+)", line)
        if match:
            memory["totalRssKb"] = int(match.group(1))
    return memory


# ---------------------------------------------------------------- package

def parse_package_info(dumpsys_package, dexopt_text, package):
    info = {"package": package}
    for key in ("versionName", "versionCode"):
        match = re.search(key + r"=(\S+)", dumpsys_package)
        if match:
            info[key] = match.group(1)
    match = re.search(r"pkgFlags=\[([^\]]*)\]", dumpsys_package)
    flags = match.group(1).split() if match else []
    info["debuggable"] = "DEBUGGABLE" in flags
    block = dexopt_text.split("[" + package + "]", 1)
    if len(block) == 2:
        match = re.search(r"\[status=([^\]]+)\]", block[1].split("\n  [", 1)[0])
        if match:
            info["compilerFilter"] = match.group(1)
    return info


# ---------------------------------------------------------------- ps -T

def parse_threads(text):
    """`ps -T -p <pid> -o TID,NAME` -> {tid: name}."""
    threads = {}
    for line in text.splitlines()[1:]:
        parts = line.split(None, 1)
        if len(parts) == 2 and parts[0].isdigit():
            threads[int(parts[0])] = parts[1].strip()
    return threads


# ---------------------------------------------------------------- logcat

_LOGCAT_LINE = re.compile(
    r"^\d\d-\d\d (\d\d:\d\d:\d\d\.\d+)\s+(\d+)\s+(\d+)\s+([VDIWEF])\s+(.*?)\s*: (.*)$"
)
_APP_FRAME = re.compile(r"\bat ((?:iba|az\.iba)\.[\w.$]+)\(([^)]*)\)")
_PLATFORM_FRAME = re.compile(
    r"\bat (android\.|androidx\.|java\.|javax\.|kotlin\.|kotlinx\.|com\.android\.|dalvik\.|libcore\.|sun\.|"
    r"jdk\.|com\.google\.android\.)"
)


def _is_app_crash(crash, package, pids):
    """Matches by process name: after a crash the app's pid is gone, or belongs to its restarted process."""
    if crash["pid"] in pids:
        return True
    name = re.escape(package) + r"(?::\S+)?"  # also the app's own subprocesses, e.g. com.app:push
    return any(re.match("Process: " + name + r"(?:,|$)", line) or re.search(">>> " + name + " <<<", line)
               for line in crash["lines"])


def parse_logcat(text, package, pids):
    """Pulls the load-related signals for the app out of a `logcat -v threadtime` dump."""
    pids = set(pids or [])
    displayed, fully_drawn = [], []
    skipped, davey, contention, slow_looper = [], [], [], []
    strict_groups = {}
    anrs, crashes = [], []

    current_strict = None  # (tid, violation, frames)
    open_crashes = {}  # logging pid -> crash; other processes can log in between its lines

    def close_strict():
        nonlocal current_strict
        if current_strict is None:
            return
        _, violation, frames = current_strict
        # first frame of our code, else the first non-platform frame (often a third-party SDK)
        app_frame = next((f for f in frames if _APP_FRAME.search(f)), None)
        sdk_frame = next((f for f in frames if not _PLATFORM_FRAME.search(f)), None)
        where = app_frame or sdk_frame or (frames[-1] if frames else "?")
        key = violation + " @ " + where
        group = strict_groups.setdefault(
            key, {"violation": violation, "where": where, "count": 0, "stack": frames[:12]}
        )
        group["count"] += 1
        current_strict = None

    for raw in text.splitlines():
        match = _LOGCAT_LINE.match(raw)
        if not match:
            continue
        time, pid, tid, _level, tag, message = match.groups()
        pid, tid = int(pid), int(tid)
        is_app = pid in pids

        if current_strict and not (tag == "StrictMode" and tid == current_strict[0] and message.startswith("\tat ")):
            close_strict()

        # before the pid filter below: a crashed process is no longer in `pids`
        if tag in ("AndroidRuntime", "DEBUG"):
            if message.startswith("FATAL EXCEPTION") or (tag == "DEBUG" and re.search(r">>> .+ <<<", message)):
                open_crashes[pid] = {"time": time, "pid": pid, "lines": [message]}
                crashes.append(open_crashes[pid])
            elif pid in open_crashes and len(open_crashes[pid]["lines"]) < 25:
                open_crashes[pid]["lines"].append(message)
            continue

        if tag == "ActivityTaskManager" and message.startswith("Displayed " + package):
            m = re.match(r"Displayed (\S+?)(?: for user \d+)?: (\+\S+)", message)
            if m:
                displayed.append({"time": time, "activity": m.group(1), "ms": parse_duration_ms(m.group(2))})
        elif tag == "ActivityTaskManager" and message.startswith("Fully drawn " + package):
            m = re.match(r"Fully drawn (\S+?)(?: for user \d+)?: (\+\S+)", message)
            if m:
                fully_drawn.append({"time": time, "activity": m.group(1), "ms": parse_duration_ms(m.group(2))})
        elif "ANR in " + package in message:
            anrs.append({"time": time, "message": message})
        elif not is_app:
            continue
        elif tag == "Choreographer":
            m = re.search(r"Skipped (\d+) frames", message)
            if m:
                skipped.append({"time": time, "tid": tid, "frames": int(m.group(1))})
        elif tag == "OpenGLRenderer" and message.startswith("Davey!"):
            m = re.search(r"duration=(\d+)ms", message)
            davey.append({"time": time, "ms": int(m.group(1)) if m else None})
        elif "Long monitor contention" in message or "Long wait of monitor" in message:
            contention.append({"time": time, "tid": tid, "message": message[:400]})
        elif tag == "Looper" and message.startswith("Slow "):
            m = re.match(r"Slow (dispatch|delivery) took (\d+)ms (\S+) h=(\S+) c=(\S+) m=(\S+)", message)
            if m:
                slow_looper.append({
                    "time": time, "kind": m.group(1), "ms": int(m.group(2)), "thread": m.group(3),
                    "handler": m.group(4), "callback": m.group(5), "what": m.group(6),
                })
        elif tag == "StrictMode":
            if message.startswith("StrictMode policy violation"):
                m = re.search(r"(android\.os\.strictmode\.\w+|\w+Violation)", message)
                current_strict = (tid, m.group(1).split(".")[-1] if m else "Violation", [])
            elif current_strict and message.startswith("\tat "):
                current_strict[2].append(message.strip())

    close_strict()

    return {
        "displayed": displayed,
        "fullyDrawn": fully_drawn,
        "skippedFrames": skipped,
        "davey": davey,
        "monitorContention": contention,
        "slowLooper": slow_looper,
        "strictMode": sorted(strict_groups.values(), key=lambda g: -g["count"]),
        "anrs": anrs,
        "crashes": [{"time": c["time"], "lines": c["lines"]} for c in crashes
                    if _is_app_crash(c, package, pids)],
    }
