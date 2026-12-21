"""Records a Perfetto trace on the device and reads the app's trace sections out of it.

The reader understands just enough of the Perfetto protobuf format to collect atrace
(`Trace.beginSection` / framework sections) begin/end markers, so no trace_processor
download is needed. Open the saved file in https://ui.perfetto.dev for everything else.
"""

import re
import time
import zlib

REMOTE_TRACE = "/data/misc/perfetto-traces/devcheck.perfetto-trace"

ATRACE_CATEGORIES = ["am", "wm", "view", "gfx", "dalvik", "res", "input", "ss", "binder_driver"]


def build_config(package, max_duration_ms):
    categories = "\n".join('      atrace_categories: "{}"'.format(c) for c in ATRACE_CATEGORIES)
    return """
buffers {{ size_kb: 131072 fill_policy: RING_BUFFER }}
buffers {{ size_kb: 4096 fill_policy: RING_BUFFER }}
data_sources {{
  config {{
    name: "linux.ftrace"
    target_buffer: 0
    ftrace_config {{
      ftrace_events: "ftrace/print"
      ftrace_events: "sched/sched_switch"
{categories}
      atrace_apps: "{package}"
    }}
  }}
}}
data_sources {{
  config {{
    name: "linux.process_stats"
    target_buffer: 1
    process_stats_config {{ scan_all_processes_on_start: true }}
  }}
}}
duration_ms: {duration}
""".format(categories=categories, package=package, duration=int(max_duration_ms))


class PerfettoSession:
    def __init__(self, adb, package, max_duration_ms=60000):
        self.adb = adb
        self.package = package
        self.max_duration_ms = max_duration_ms
        self.pid = None

    def start(self):
        self.adb.shell("rm -f " + REMOTE_TRACE)
        config = build_config(self.package, self.max_duration_ms).encode()
        out = self.adb.shell(
            "perfetto --txt -c - -o {} --background-wait".format(REMOTE_TRACE),
            input_bytes=config, timeout=30,
        )
        pid = out.strip().splitlines()[-1].strip() if out.strip() else ""
        if not pid.isdigit():
            # older perfetto without --background-wait
            out = self.adb.shell(
                "perfetto --txt -c - -o {} --background".format(REMOTE_TRACE),
                input_bytes=config, timeout=30,
            )
            pid = out.strip().splitlines()[-1].strip() if out.strip() else ""
            time.sleep(1.5)
        if not pid.isdigit():
            raise RuntimeError("perfetto did not start: " + out.strip())
        self.pid = int(pid)

    def stop(self, local_path):
        if self.pid is None:
            return None
        self.adb.shell("kill -TERM {}".format(self.pid))
        for _ in range(60):
            if not self.adb.shell("ls /proc/{}/cmdline 2>/dev/null".format(self.pid)).strip():
                break
            time.sleep(0.25)
        self.adb.pull(REMOTE_TRACE, local_path)
        return local_path


# ---------------------------------------------------------------- protobuf reading

def _varint(buf, pos):
    result = shift = 0
    while True:
        byte = buf[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return result, pos
        shift += 7


def _fields(buf, start=0, end=None):
    """Yields (field_number, wire_type, value) where value is an int or a (start, end) span."""
    pos, end = start, len(buf) if end is None else end
    while pos < end:
        key, pos = _varint(buf, pos)
        field, wire = key >> 3, key & 7
        if wire == 0:
            value, pos = _varint(buf, pos)
        elif wire == 1:
            value, pos = int.from_bytes(buf[pos:pos + 8], "little"), pos + 8
        elif wire == 2:
            length, pos = _varint(buf, pos)
            value, pos = (pos, pos + length), pos + length
        elif wire == 5:
            value, pos = int.from_bytes(buf[pos:pos + 4], "little"), pos + 4
        else:
            raise ValueError("unsupported wire type {}".format(wire))
        yield field, wire, value


def _iter_packets(buf):
    """Trace.packet = 1; TracePacket.compressed_packets = 50 holds more packets (zlib)."""
    for field, wire, span in _fields(buf):
        if field != 1 or wire != 2:
            continue
        yield buf, span
        for pfield, pwire, pvalue in _fields(buf, *span):
            if pfield == 50 and pwire == 2:
                inner = zlib.decompress(bytes(buf[pvalue[0]:pvalue[1]]))
                for item in _iter_packets(inner):
                    yield item


def _read_prints_and_names(buf):
    """-> (print events [(ts, tid, text)], thread names {tid: name}, process names {pid: name})."""
    prints, threads, processes = [], {}, {}
    for pbuf, span in _iter_packets(buf):
        for field, wire, value in _fields(pbuf, *span):
            if field == 1 and wire == 2:  # FtraceEventBundle
                for bfield, bwire, bvalue in _fields(pbuf, *value):
                    if bfield != 2 or bwire != 2:  # FtraceEvent
                        continue
                    ts = tid = None
                    text = None
                    for efield, ewire, evalue in _fields(pbuf, *bvalue):
                        if efield == 1 and ewire == 0:
                            ts = evalue
                        elif efield == 2 and ewire == 0:
                            tid = evalue
                        elif efield == 3 and ewire == 2:  # PrintFtraceEvent
                            for pf, pw, pv in _fields(pbuf, *evalue):
                                if pf == 2 and pw == 2:
                                    text = bytes(pbuf[pv[0]:pv[1]]).decode("utf-8", "replace")
                    if text is not None and ts is not None:
                        prints.append((ts, tid, text))
            elif field == 2 and wire == 2:  # ProcessTree
                for tfield, twire, tvalue in _fields(pbuf, *value):
                    if tfield == 1 and twire == 2:  # Process
                        pid, cmd = None, None
                        for f, w, v in _fields(pbuf, *tvalue):
                            if f == 1 and w == 0:
                                pid = v
                            elif f == 3 and w == 2 and cmd is None:
                                cmd = bytes(pbuf[v[0]:v[1]]).decode("utf-8", "replace")
                        if pid is not None and cmd:
                            processes[pid] = cmd
                    elif tfield == 2 and twire == 2:  # Thread
                        tid, name = None, None
                        for f, w, v in _fields(pbuf, *tvalue):
                            if f == 1 and w == 0:
                                tid = v
                            elif f == 2 and w == 2:
                                name = bytes(pbuf[v[0]:v[1]]).decode("utf-8", "replace")
                        if tid is not None and name:
                            threads[tid] = name
    prints.sort(key=lambda item: item[0])
    return prints, threads, processes


def _build_slices(prints, pid):
    """Turns B/E markers of one process into closed slices per thread."""
    stacks, slices = {}, []
    last_ts = prints[-1][0] if prints else 0
    for ts, tid, text in prints:
        text = text.rstrip("\n")
        if not text or text[0] not in "BE" or (len(text) > 1 and text[1] != "|"):
            continue
        parts = text.split("|", 2)
        if text[0] == "B":
            if len(parts) < 3 or not parts[1].isdigit() or int(parts[1]) != pid:
                continue
            stacks.setdefault(tid, []).append((ts, parts[2]))
        else:
            if len(parts) >= 2 and parts[1].isdigit() and int(parts[1]) != pid:
                continue
            stack = stacks.get(tid)
            if stack:
                begin, name = stack.pop()
                slices.append({"tid": tid, "ts": begin, "dur": ts - begin, "name": name, "depth": len(stack)})
    for tid, stack in stacks.items():
        while stack:
            begin, name = stack.pop()
            slices.append({"tid": tid, "ts": begin, "dur": last_ts - begin, "name": name,
                           "depth": len(stack), "unfinished": True})
    return slices


_APK_PATH = re.compile(r"/data/app/[^ )]*/")


_FRAME_ID = re.compile(r"^(Choreographer#doFrame)\b.*")


def _short(name):
    name = _FRAME_ID.sub(r"\1", _APK_PATH.sub("", name))
    if name.startswith(("Lock contention on ", "monitor contention with owner ")):
        return name[:140]
    return name[:200]


def _union_ms(items):
    """Wall time covered by the slices, nested or overlapping slices counted once."""
    covered, end = 0, None
    for s in sorted(items, key=lambda s: s["ts"]):
        start, stop = s["ts"], s["ts"] + s["dur"]
        if end is None or start >= end:
            covered += stop - start
            end = stop
        elif stop > end:
            covered += stop - end
            end = stop
    return covered / 1e6


def analyze(path, pid, thread_names=None, long_task_ms=100, max_timeline_slices=6000):
    """Main-thread focused summary of a pulled trace for the app process `pid`."""
    with open(path, "rb") as handle:
        buf = memoryview(handle.read())
    prints, trace_threads, _processes = _read_prints_and_names(buf)
    names = dict(trace_threads)
    names.update(thread_names or {})
    slices = _build_slices(prints, pid)
    if not slices:
        return {"available": False, "reason": "no trace sections found for pid {}".format(pid)}

    t0 = min(s["ts"] for s in slices)
    ms = 1e6
    main = [s for s in slices if s["tid"] == pid]
    main_top = [s for s in main if s["depth"] == 0]

    def total(names_prefixes, items):
        return _union_ms([s for s in items if s["name"].startswith(tuple(names_prefixes))])

    bind = [s for s in main_top if s["name"] == "bindApplication"]
    long_tasks = [s for s in main_top if s["dur"] / ms >= long_task_ms and s["name"] != "bindApplication"]
    end = max(s["ts"] + s["dur"] for s in slices)

    per_thread = {}
    for s in slices:
        if s["depth"] == 0:
            per_thread[s["tid"]] = per_thread.get(s["tid"], 0) + s["dur"]
    threads = sorted(
        ({"tid": tid, "name": "main" if tid == pid else names.get(tid, str(tid)), "busyMs": round(d / ms, 1)}
         for tid, d in per_thread.items()),
        key=lambda t: -t["busyMs"],
    )[:12]

    # aggregate main-thread time by section name (self-inclusive, any depth)
    by_name = {}
    for s in main:
        key = _short(s["name"])
        entry = by_name.setdefault(key, {"name": key, "count": 0, "totalMs": 0.0, "maxMs": 0.0})
        entry["count"] += 1
        entry["totalMs"] += s["dur"] / ms
        entry["maxMs"] = max(entry["maxMs"], s["dur"] / ms)
    top_sections = sorted(by_name.values(), key=lambda e: -e["maxMs"])[:25]
    for entry in top_sections:
        entry["totalMs"] = round(entry["totalMs"], 1)
        entry["maxMs"] = round(entry["maxMs"], 1)

    timeline_threads = [pid] + [t["tid"] for t in threads if t["tid"] != pid][:5]
    timeline = [
        {"t": s["tid"], "s": round((s["ts"] - t0) / ms, 2), "d": round(s["dur"] / ms, 2),
         "n": _short(s["name"]), "z": s["depth"]}
        for s in slices
        if s["tid"] in timeline_threads and s["depth"] <= 5 and s["dur"] >= 0.3 * ms
    ]
    timeline.sort(key=lambda s: -s["d"])
    timeline = timeline[:max_timeline_slices]

    return {
        "available": True,
        "spanMs": round((end - t0) / ms, 1),
        "mainBusyMs": round(sum(s["dur"] for s in main_top) / ms, 1),
        "bindApplicationMs": round(bind[0]["dur"] / ms, 1) if bind else None,
        "longestMainTaskMs": round(max((s["dur"] for s in main_top if s["name"] != "bindApplication"),
                                       default=0) / ms, 1),
        "longTasks": [
            {"name": _short(s["name"]), "startMs": round((s["ts"] - t0) / ms, 1), "ms": round(s["dur"] / ms, 1)}
            for s in sorted(long_tasks, key=lambda s: -s["dur"])[:20]
        ],
        "longTaskCount": len(long_tasks),
        "lockContentionMs": round(total(["Lock contention", "monitor contention"], main), 1),
        "classLoadingMs": round(total(["VerifyClass", "Class init", "OpenDexFilesFromOat",
                                      "ClassLoaderContext", "Load class", "Open dex file",
                                      "Extract dex file", "Verify dex file"], main), 1),
        "inflateMs": round(total(["inflate", "Inflate"], main), 1),
        "threads": threads,
        "topSections": top_sections,
        "timelineThreads": [
            {"tid": tid, "name": "main" if tid == pid else names.get(tid, str(tid))} for tid in timeline_threads
        ],
        "timeline": timeline,
    }
