"""Builds the self-contained HTML report (optionally against a baseline run)."""

import base64
import json
import os
import statistics

TEMPLATE = os.path.join(os.path.dirname(__file__), "report_template.html")

# key, label, unit, source, path, budget (warn, fail) or None, noise floor for "worse than baseline"
METRICS = [
    ("startup.totalTime", "Açılış vaxtı (TTID)", "ms", "runs", ("startup", "totalTime"), "startup", 50),
    ("startup.fullyDrawn", "Tam çəkilmə (TTFD)", "ms", "runs", ("logcat", "fullyDrawn", 0, "ms"), None, 50),
    ("trace.bindApplicationMs", "bindApplication", "ms", "trace", ("trace", "bindApplicationMs"), (800, 2000), 50),
    ("trace.longestMainTaskMs", "Ən uzun main thread işi", "ms", "trace", ("trace", "longestMainTaskMs"),
     (100, 500), 30),
    ("trace.longTaskCount", "Uzun işlər (>100 ms)", "", "trace", ("trace", "longTaskCount"), (1, 4), 1),
    ("trace.classLoadingMs", "Sinif / dex yükləmə", "ms", "trace", ("trace", "classLoadingMs"), None, 50),
    ("trace.lockContentionMs", "Lock gözləmə (main)", "ms", "trace", ("trace", "lockContentionMs"), (50, 200), 20),
    ("trace.mainBusyMs", "Main thread məşğulluğu", "ms", "trace", ("trace", "mainBusyMs"), None, 100),
    ("frames.jankyPct", "Janky kadrlar", "%", "runs", ("frames", "jankyPct"), (10, 25), 2),
    ("frames.p90", "Kadr vaxtı p90", "ms", "runs", ("frames", "p90"), (32, 50), 4),
    ("frames.p99", "Kadr vaxtı p99", "ms", "runs", ("frames", "p99"), (100, 300), 10),
    ("frames.frozenFrames", "Donmuş kadrlar (>700 ms)", "", "runs", ("frames", "frozenFrames"), (1, 3), 1),
    ("frames.totalFrames", "Çəkilən kadrlar", "", "runs", ("frames", "totalFrames"), None, None),
    ("memory.totalPssKb", "Yaddaş (Total PSS)", "MB", "runs", ("memory", "totalPssKb"), None, 5 * 1024),
    ("memory.javaHeapKb", "Java heap", "MB", "runs", ("memory", "javaHeapKb"), None, 3 * 1024),
    ("memory.nativeHeapKb", "Native heap", "MB", "runs", ("memory", "nativeHeapKb"), None, 3 * 1024),
    ("memory.graphicsKb", "Graphics", "MB", "runs", ("memory", "graphicsKb"), None, 3 * 1024),
    ("logcat.skipped", "Buraxılmış kadrlar (Choreographer)", "", "runs", "skipped", (30, 100), 5),
    ("logcat.strictMode", "StrictMode pozuntuları", "", "runs", "strict", None, 1),
    ("logcat.contention", "Uzun monitor gözləmələri", "", "runs", "contention", (1, 5), 1),
    ("logcat.fatal", "ANR / crash", "", "runs", "fatal", (1, 1), 1),
]

# Judged by the worst run, not the median: one crash in five runs is still a crash.
WORST_RUN = {"logcat.fatal"}

STARTUP_BUDGETS = {"COLD": (2000, 5000), "WARM": (1000, 2000), "HOT": (500, 1500)}

GROUPS = [
    ("Açılış", ["startup."]),
    ("Main thread (Perfetto)", ["trace."]),
    ("Kadrlar", ["frames."]),
    ("Yaddaş", ["memory."]),
    ("Logcat siqnalları", ["logcat."]),
]


def _dig(item, path):
    for key in path:
        if item is None:
            return None
        if isinstance(key, int):
            item = item[key] if isinstance(item, list) and len(item) > key else None
        else:
            item = item.get(key) if isinstance(item, dict) else None
    return item


def _special(iteration, kind):
    logcat = iteration.get("logcat") or {}
    if kind == "skipped":
        return sum(e["frames"] for e in logcat.get("skippedFrames", []))
    if kind == "strict":
        return sum(g["count"] for g in logcat.get("strictMode", []))
    if kind == "contention":
        return len(logcat.get("monitorContention", []))
    if kind == "fatal":
        return len(logcat.get("anrs", [])) + len(logcat.get("crashes", []))
    return None


def _all_iterations(run):
    """Measured runs plus the traced one."""
    traced = run.get("tracedRun")
    return run.get("iterations", []) + ([traced] if traced else [])


def _values(run, source, path):
    if source == "trace":
        traced = run.get("tracedRun") or {}
        value = _dig(traced, path) if (traced.get("trace") or {}).get("available") else None
        return [value] if value is not None else []
    values = []
    iterations = run.get("iterations", [])
    if path == "fatal":
        iterations = _all_iterations(run)
    for iteration in iterations:
        value = _special(iteration, path) if isinstance(path, str) else _dig(iteration, path)
        if value is not None:
            values.append(value)
    return values


def _launch_state(run):
    states = [(_dig(i, ("startup", "launchState")) or "") for i in run.get("iterations", [])]
    states = [s for s in states if s]
    return max(set(states), key=states.count) if states else None


def summarize(run, baseline=None):
    budgets_override = run.get("scenario", {}).get("budgets", {})
    state = _launch_state(run)
    metrics = []
    for key, label, unit, source, path, budget, noise in METRICS:
        values = _values(run, source, path)
        if not values:
            continue
        if budget == "startup":
            budget = STARTUP_BUDGETS.get(state or "", None)
        override = budgets_override.get(key)
        if override:
            budget = (override.get("warn"), override.get("fail"))
        typical = max if key in WORST_RUN else statistics.median
        median = typical(values)
        entry = {
            "key": key, "label": label, "unit": unit, "source": source,
            "values": values, "median": median, "min": min(values), "max": max(values),
            "budget": list(budget) if budget else None, "status": "info",
            "aggregate": "max" if key in WORST_RUN else "median",
        }
        if key == "startup.totalTime" and state:
            entry["label"] = "{} ({})".format(label, state.lower())
        if budget:
            warn, fail = budget
            entry["status"] = "fail" if fail is not None and median >= fail else (
                "warn" if warn is not None and median >= warn else "pass")
        if baseline is not None:
            base_values = _values(baseline, source, path)
            if base_values:
                base = typical(base_values)
                entry["baseline"] = {"values": base_values, "median": base}
                delta = median - base
                entry["delta"] = delta
                entry["deltaPct"] = (delta / base * 100.0) if base else None
                # one traced sample per side is noisier than the medians of the measured runs
                min_pct = 0.25 if source == "trace" else 0.10
                if noise is not None and delta > noise and (base == 0 or delta / base > min_pct):
                    entry["regression"] = True
                elif noise is not None and -delta > noise and base and -delta / base > min_pct:
                    entry["improvement"] = True
        metrics.append(entry)
    return metrics


def _process_gone(run):
    """Runs that ended without the app process: a crash or a kill, so never a clean pass."""
    return [i for i in _all_iterations(run) if i.get("error")]


def verdict(metrics, run):
    if any(m["status"] == "fail" for m in metrics):
        return "fail"
    if any(m["status"] == "warn" or m.get("regression") for m in metrics) or _process_gone(run):
        return "warn"
    return "pass"


def _embed_images(run, run_dir):
    first = next(iter(run.get("iterations", [])), {})
    images = []
    for shot in first.get("screenshots", []) or []:
        path = os.path.join(run_dir, shot["file"])
        if os.path.exists(path):
            with open(path, "rb") as handle:
                images.append({"name": shot["name"],
                               "src": "data:image/png;base64," + base64.b64encode(handle.read()).decode()})
    return images


def _slim(run):
    """Drops what the page does not need, keeps the rest for the raw-data view."""
    run = json.loads(json.dumps(run))
    for iteration in run.get("iterations", []):
        (iteration.get("frames") or {}).pop("histogram_raw", None)
    return run


def build(run_path, baseline_path=None, out_path=None):
    with open(run_path) as handle:
        run = json.load(handle)
    baseline = None
    if baseline_path:
        with open(baseline_path) as handle:
            baseline = json.load(handle)

    metrics = summarize(run, baseline)
    data = {
        "run": _slim(run),
        "baseline": _slim(baseline) if baseline else None,
        "metrics": metrics,
        "groups": GROUPS,
        "verdict": verdict(metrics, run),
        "images": _embed_images(run, os.path.dirname(os.path.abspath(run_path))),
        "baselineImages": _embed_images(baseline, os.path.dirname(os.path.abspath(baseline_path)))
        if baseline else [],
        "paths": {"run": os.path.abspath(run_path), "baseline": os.path.abspath(baseline_path)
                  if baseline_path else None},
    }
    with open(TEMPLATE, encoding="utf-8") as handle:
        template = handle.read()
    payload = json.dumps(data, ensure_ascii=False).replace("</", "<\\/")
    html = template.replace("/*__DEVCHECK_DATA__*/null", payload)
    out_path = out_path or os.path.join(os.path.dirname(os.path.abspath(run_path)), "report.html")
    with open(out_path, "w", encoding="utf-8") as handle:
        handle.write(html)
    return out_path, data["verdict"]


def compact_summary(run_path, baseline_path=None):
    """Small JSON view of a run (and its baseline) for the app and the AI interpretation."""
    with open(run_path) as handle:
        run = json.load(handle)
    baseline = None
    if baseline_path:
        with open(baseline_path) as handle:
            baseline = json.load(handle)
    metrics = summarize(run, baseline)
    trace = (run.get("tracedRun") or {}).get("trace") or {}
    strict = {}
    launches = []
    errors = []
    for iteration in run.get("iterations", []):
        for group in (iteration.get("logcat") or {}).get("strictMode", []):
            key = group["violation"] + " @ " + group["where"]
            strict[key] = strict.get(key, 0) + group["count"]
        for launch in iteration.get("launches", []):
            launches.append({k: launch.get(k) for k in ("label", "launchState", "totalTime")})
        for step in iteration.get("steps", []):
            if step.get("error"):
                errors.append("{} {}: {}".format(step["action"], step.get("label", ""), step["error"]))
    for iteration in _process_gone(run):
        errors.append("{} {}: {}".format(iteration.get("kind", "run"), iteration.get("index", ""), iteration["error"]))
    logcat = [(i.get("logcat") or {}) for i in _all_iterations(run)]
    return {
        "label": run.get("label"),
        "baselineLabel": baseline.get("label") if baseline else None,
        "scenario": run.get("scenario", {}).get("name"),
        "device": run.get("device"),
        "app": run.get("app"),
        "verdict": verdict(metrics, run),
        "metrics": [
            {k: m.get(k) for k in ("key", "label", "unit", "median", "min", "max", "budget", "status",
                                   "delta", "deltaPct", "regression", "improvement", "aggregate")}
            for m in metrics
        ],
        "launches": launches[:40],
        "trace": {
            "available": bool(trace.get("available")),
            "longTasks": trace.get("longTasks", [])[:10],
            "topSections": trace.get("topSections", [])[:15],
            "threads": trace.get("threads", [])[:8],
        },
        "strictMode": sorted(({"where": k, "count": v} for k, v in strict.items()), key=lambda g: -g["count"])[:10],
        "anrs": sum(len(l.get("anrs", [])) for l in logcat),
        "crashes": [c["lines"][:8] for l in logcat for c in l.get("crashes", [])][:3],
        "monitorContention": [c["message"] for l in logcat for c in l.get("monitorContention", [])][:5],
        "stepErrors": errors[:20],
    }
