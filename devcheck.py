#!/usr/bin/env python3
"""devcheck — measure the load a feature puts on a real device and see it in an HTML report.

  python3 devcheck.py devices
  python3 devcheck.py run scenarios/cold_start.json --label develop
  python3 devcheck.py run scenarios/cold_start.json --label my-feature --baseline results/<dir>
  python3 devcheck.py report results/<dir> [--baseline results/<dir>]

See README.md.
"""

import argparse
import os
import subprocess
import sys
import webbrowser

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from lib import report  # noqa: E402
from lib.adb import Adb  # noqa: E402
from lib.runner import Runner, load_scenario, make_out_dir  # noqa: E402

DEFAULT_PACKAGE = "iba.mobilbank.regression"
DEFAULT_RESULTS = os.path.join(HERE, "results")


def _run_json(path):
    """Accepts a run directory or its run.json."""
    if os.path.isdir(path):
        path = os.path.join(path, "run.json")
    if not os.path.isfile(path):
        sys.exit("devcheck: no run.json at " + path)
    return path


def _scenario_path(path):
    if os.path.isfile(path):
        return path
    candidate = os.path.join(HERE, "scenarios", path if path.endswith(".json") else path + ".json")
    if os.path.isfile(candidate):
        return candidate
    sys.exit("devcheck: scenario not found: " + path)


def _pick_device(serial):
    devices = Adb.devices()
    if serial:
        return serial
    if not devices:
        sys.exit("devcheck: no device connected (adb devices is empty)")
    if len(devices) > 1:
        listed = ", ".join("{} ({})".format(d["serial"], d["model"]) for d in devices)
        sys.exit("devcheck: several devices connected, pass --serial. Found: " + listed)
    return devices[0]["serial"]


def cmd_devices(_args):
    devices = Adb.devices()
    if not devices:
        print("No devices. Connect one with USB debugging or start an emulator.")
    for device in devices:
        print("{serial}\t{model}".format(**device))


def cmd_run(args):
    scenario = load_scenario(_scenario_path(args.scenario))
    if args.iterations is not None:
        scenario["iterations"] = args.iterations
    if args.warmup is not None:
        scenario["warmup"] = args.warmup
    if args.no_trace:
        scenario["trace"] = False
    adb = Adb(_pick_device(args.serial))
    out_dir = make_out_dir(args.out, args.label)
    runner = Runner(adb, args.package, scenario, out_dir,
                    interactive=not args.non_interactive, compile_mode=args.compile)
    run_path = runner.run(args.label)
    baseline = _run_json(args.baseline) if args.baseline else None
    html, verdict = report.build(run_path, baseline)
    print("[devcheck] report: {}  ({})".format(html, verdict.upper()))
    if not args.no_open:
        webbrowser.open("file://" + html)
    return 2 if verdict == "fail" and args.fail_on_budget else 0


def cmd_report(args):
    html, verdict = report.build(_run_json(args.run), _run_json(args.baseline) if args.baseline else None, args.out)
    print("[devcheck] report: {}  ({})".format(html, verdict.upper()))
    if not args.no_open:
        webbrowser.open("file://" + os.path.abspath(html))
    return 0


def cmd_summary(args):
    import json
    data = report.compact_summary(_run_json(args.run), _run_json(args.baseline) if args.baseline else None)
    print(json.dumps(data, ensure_ascii=False, indent=1))
    return 0


def cmd_list(args):
    base = args.out
    if not os.path.isdir(base):
        print("No results yet in " + base)
        return 0
    for name in sorted(os.listdir(base)):
        if os.path.isfile(os.path.join(base, name, "run.json")):
            print(os.path.join(base, name))
    return 0


def main():
    parser = argparse.ArgumentParser(prog="devcheck", description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("devices", help="list connected devices").set_defaults(func=cmd_devices)

    run = sub.add_parser("run", help="run a scenario on the device and build the report")
    run.add_argument("scenario", help="scenario JSON path, or a name from scenarios/")
    run.add_argument("--label", required=True, help="name of this build, e.g. develop or ST-1234")
    run.add_argument("--package", default=DEFAULT_PACKAGE, help="app id (default %(default)s)")
    run.add_argument("--baseline", help="earlier run dir to compare against")
    run.add_argument("--serial", help="adb serial when several devices are connected")
    run.add_argument("--iterations", type=int, help="override the scenario's measured runs")
    run.add_argument("--warmup", type=int, help="override the scenario's warm-up runs")
    run.add_argument("--no-trace", action="store_true", help="skip the extra Perfetto-traced run")
    run.add_argument("--compile", metavar="FILTER",
                     help="recompile the app first: speed-profile (Play install), verify (fresh install, "
                          "no profile), speed, or reset")
    run.add_argument("--non-interactive", action="store_true", help="skip 'pause' steps (CI)")
    run.add_argument("--fail-on-budget", action="store_true", help="exit with code 2 when a budget fails")
    run.add_argument("--no-open", action="store_true", help="do not open the report in a browser")
    run.add_argument("--out", default=DEFAULT_RESULTS, help="results folder (default %(default)s)")
    run.set_defaults(func=cmd_run)

    rep = sub.add_parser("report", help="rebuild a report from saved results")
    rep.add_argument("run", help="run dir or run.json")
    rep.add_argument("--baseline", help="run dir or run.json to compare against")
    rep.add_argument("-o", "--out", help="output HTML path (default: report.html in the run dir)")
    rep.add_argument("--no-open", action="store_true")
    rep.set_defaults(func=cmd_report)

    summ = sub.add_parser("summary", help="print a compact JSON summary of a run")
    summ.add_argument("run", help="run dir or run.json")
    summ.add_argument("--baseline", help="run dir or run.json to compare against")
    summ.set_defaults(func=cmd_summary)

    lst = sub.add_parser("list", help="list saved runs")
    lst.add_argument("--out", default=DEFAULT_RESULTS)
    lst.set_defaults(func=cmd_list)

    args = parser.parse_args()
    try:
        sys.exit(args.func(args) or 0)
    except subprocess.TimeoutExpired as error:
        sys.exit("devcheck: adb timed out: {}".format(error))
    except KeyboardInterrupt:
        sys.exit("devcheck: interrupted")


if __name__ == "__main__":
    main()
