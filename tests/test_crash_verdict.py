"""A crash must never end in PASS. Run: python3 -m unittest discover tests"""

import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lib import parsers, report  # noqa: E402

PKG = "com.acme.shop"


def line(pid, tag, message, level="E"):
    return "12-23 10:00:00.000  {0}  {0} {1} {2}: {3}".format(pid, level, tag, message)


def java_crash(pid, process):
    return [line(pid, "AndroidRuntime", m) for m in (
        "FATAL EXCEPTION: main", "Process: {}, PID: {}".format(process, pid),
        "java.lang.NullPointerException", "\tat com.acme.shop.Main.onCreate(Main.kt:5)")]


def crashes(lines, pids=()):
    return parsers.parse_logcat("\n".join(lines), PKG, list(pids))["crashes"]


class ParseCrash(unittest.TestCase):
    def test_process_is_gone(self):
        found = crashes(java_crash(4242, PKG))
        self.assertEqual(1, len(found))
        self.assertIn("\tat com.acme.shop.Main.onCreate(Main.kt:5)", found[0]["lines"])

    def test_app_restarted_with_another_pid(self):
        self.assertEqual(1, len(crashes(java_crash(4242, PKG), [5000])))

    def test_app_subprocess(self):
        self.assertEqual(1, len(crashes(java_crash(4242, PKG + ":push"))))

    def test_other_apps_are_ignored(self):
        self.assertEqual([], crashes(java_crash(7, "com.other") + java_crash(8, PKG + ".beta"), [4242]))

    def test_interleaved_lines_do_not_cut_the_crash(self):
        mixed = []
        for a, b in zip(java_crash(4242, PKG), java_crash(7, "com.other")):
            mixed += [a, b, line(4242, "Choreographer", "x")]
        found = crashes(mixed)
        self.assertEqual(1, len(found))
        self.assertEqual(4, len(found[0]["lines"]))

    def test_two_crashes(self):
        self.assertEqual(2, len(crashes(java_crash(1, PKG) + java_crash(2, PKG))))
        self.assertEqual(2, len(crashes(java_crash(1, PKG) + java_crash(1, PKG))))

    def test_native_crash(self):
        def tombstone(pid, process):
            return [line(pid, "DEBUG", m, "F") for m in (
                "*** *** ***", "pid: 4242, tid: 4242, name: main  >>> {} <<<".format(process),
                "signal 11 (SIGSEGV), code 1")]
        self.assertEqual(1, len(crashes(tombstone(900, PKG))))
        self.assertEqual([], crashes(tombstone(900, "com.other")))


def iteration(index, crashed=False, gone=False):
    item = {"index": index, "kind": "run", "steps": [], "launches": [],
            "logcat": {"crashes": [{"time": "t", "lines": ["FATAL EXCEPTION: main"]}] if crashed else []}}
    if gone:
        item["error"] = "app process is not running at the end of the iteration"
    return item


class Verdict(unittest.TestCase):
    def summary(self, iterations, traced=None):
        run = {"label": "x", "scenario": {"name": "x"}, "iterations": iterations, "tracedRun": traced}
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "run.json")
            with open(path, "w") as handle:
                json.dump(run, handle)
            html, verdict = report.build(path)
            summary = report.compact_summary(path)
            self.assertEqual(verdict, summary["verdict"])
        return summary

    def test_healthy_runs_pass(self):
        summary = self.summary([iteration(i) for i in (1, 2, 3)], iteration(1))
        self.assertEqual("pass", summary["verdict"])
        self.assertEqual([], summary["stepErrors"])

    def test_one_crash_in_three_runs_fails(self):
        self.assertEqual("fail", self.summary([iteration(1), iteration(2, crashed=True), iteration(3)])["verdict"])

    def test_crash_only_in_traced_run_fails(self):
        summary = self.summary([iteration(1)], iteration(1, crashed=True))
        self.assertEqual("fail", summary["verdict"])
        self.assertEqual(1, len(summary["crashes"]))

    def test_missing_process_without_crash_log_warns(self):
        summary = self.summary([iteration(1), iteration(2, gone=True)])
        self.assertEqual("warn", summary["verdict"])
        self.assertEqual(1, len(summary["stepErrors"]))


if __name__ == "__main__":
    unittest.main()
