#!/usr/bin/env python3
"""Unit tests for the server-side LLM tool wrappers in tools/chat_tools.py.

Run: python3 -m unittest tests.test_chat_tools   (from the repository root)
"""
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from tools import chat_tools
from tools import sysjournal
from tools import tasks as tool_tasks
from tools import web as tool_web


def run_tool(name: str, args: dict, config: dict, max_output: int = 4096) -> str:
    return chat_tools.run(name, args, config=config, stop=threading.Event(), max_output=max_output, changed=[])


class ReadUserFileTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.config = {"workspace": Path(tmp.name)}
        # 10 lines of 4 chars each: 40 chars.
        (self.config["workspace"] / "ten.txt").write_text(
            "".join(f"L{i:02d}\n" for i in range(1, 11)), encoding="utf-8")

    def read(self, **args) -> str:
        return run_tool("read_user_file", {"name": "ten.txt", **args}, self.config)

    def test_small_max_chars_is_honoured(self):
        self.assertEqual(self.read(offset=0, max_chars=7),
                         "[ten.txt offset 0..7 of 40 chars (10 lines); next_offset=7]\nL01\nL02")
        self.assertEqual(self.read(offset=5, max_chars=3),
                         "[ten.txt offset 5..8 of 40 chars (10 lines); next_offset=8]\n02\n")
        self.assertEqual(self.read(start_line=1, end_line=3, max_chars=5).split("\n", 1)[1], "L01\nL")

    def test_empty_line_range_is_reported_as_empty(self):
        self.assertEqual(self.read(start_line=100, end_line=105),
                         "[ten.txt empty: start_line 100 is beyond line 10 (file has 10 lines, 40 chars)]\n")
        self.assertEqual(self.read(start_line=5, end_line=3),
                         "[ten.txt empty: start_line 5 is beyond line 3 (file has 10 lines, 40 chars)]\n")

    def test_missing_file_error_names_the_closest_existing_files(self):
        ws = self.config["workspace"]
        (ws / "outputs").mkdir()
        (ws / "outputs" / "web_fetch--example.com-docs-a.html.txt").write_text("x", encoding="utf-8")
        cases = [
            ("read_user_file", {"name": "Ten.text"}, "'ten.txt'"),
            ("read_user_file", {"name": "web_fetch--example.com-docs.txt"}, "'outputs/web_fetch--example.com-docs-a.html.txt'"),
            ("patch_user_file", {"name": "tne.txt", "find": "L01", "replace": "x"}, "'ten.txt'"),
        ]
        for tool, args, expected in cases:
            with self.subTest(args=args), self.assertRaises(chat_tools.ToolError) as caught:
                run_tool(tool, args, self.config)
            self.assertEqual(str(caught.exception), f"File '{args['name']}' not found. Did you mean: {expected}?")

    def test_missing_file_with_no_similar_name_gets_no_suggestion(self):
        with self.assertRaises(chat_tools.ToolError) as caught:
            self.read(name="quarterly-report.pdf")
        self.assertEqual(str(caught.exception), "File 'quarterly-report.pdf' not found.")


class SpillNameTests(unittest.TestCase):
    def test_name_is_the_call_arguments_rendered_as_a_path(self):
        self.assertEqual(chat_tools.spill_name("web_fetch", "docs.python.org/3/library/difflib.html"),
                         "outputs/web_fetch--docs.python.org-3-library-difflib.html.txt")
        self.assertEqual(chat_tools.spill_name("sysjournal_read", "rado", None, "warning", "CUDA|OOM", ""),
                         "outputs/sysjournal_read--rado-warning-CUDA-OOM.txt")

    def test_long_arguments_sharing_a_prefix_get_distinct_bounded_names(self):
        prefix = "example.com/" + "segment/" * 20
        one, two = (chat_tools.spill_name("web_fetch", prefix + tail) for tail in ("one", "two"))
        self.assertNotEqual(one, two)
        self.assertEqual(one, chat_tools.spill_name("web_fetch", prefix + "one"))
        self.assertLessEqual(len(one), len("outputs/web_fetch--.txt") + chat_tools.SPILL_SLUG_MAX + 9)


class SysjournalReadTests(unittest.TestCase):
    def test_priority_and_regex_filters_reach_the_journal_reader(self):
        output = "\n".join([
            "2026-12-10T12:00:00+00:00 host rado[1]: info routine",
            "2026-12-10T12:01:00+00:00 host rado[1]: warning CUDA failed",
            "2026-12-10T12:02:00+00:00 host rado[1]: warning unrelated",
        ])
        proc = SimpleNamespace(returncode=0, stdout=output, stderr="")

        with mock.patch.object(sysjournal.subprocess, "run", return_value=proc) as run:
            result = run_tool("sysjournal_read", {
                "unit": "rado",
                "priority": "warning",
                "grep": "cuda|oom",
                "ignore_case": True,
            }, {"journal_units": ["rado"]})

        command = run.call_args.args[0]
        self.assertEqual(command[command.index("-p") + 1], "warning")
        self.assertIn("warning CUDA failed", result)
        self.assertNotIn("info routine", result)
        self.assertNotIn("warning unrelated", result)

    def test_repeated_oversized_call_reuses_one_spill_file_and_one_result(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        config = {"journal_units": ["rado"], "workspace": Path(tmp.name)}
        args = {"unit": "rado", "priority": "warning", "grep": "cuda|oom", "ignore_case": True}
        proc = SimpleNamespace(returncode=0, stderr="", stdout="\n".join(
            f"2026-12-10T12:00:{i:02d}+00:00 host rado[1]: warning CUDA failed" for i in range(60)))

        with mock.patch.object(sysjournal.subprocess, "run", return_value=proc):
            first = run_tool("sysjournal_read", args, config, max_output=200)
            second = run_tool("sysjournal_read", args, config, max_output=200)

        self.assertEqual(first, second)
        self.assertIn('saved to "outputs/sysjournal_read--rado-warning-cuda-oom-i.txt"', first)
        self.assertEqual([f.name for f in (config["workspace"] / "outputs").iterdir()],
                         ["sysjournal_read--rado-warning-cuda-oom-i.txt"])


class RunPythonTaskTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.ws = Path(tmp.name)
        self.config = {"workspace": self.ws, "with_tasks": True}

    def wait_finished(self, name: str) -> dict:
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            result = tool_tasks.read_result(self.ws, name)
            if result["status"] != "running":
                return result
            time.sleep(0.05)
        self.fail(f"task {name} did not finish")

    def test_task_files_live_under_its_name_and_a_rerun_archives_the_earlier_run(self):
        first = run_tool("run_python_task", {"name": "Parse logs/v2", "code": "open('kept.txt', 'w').write('k')\nprint('one')"}, self.config)
        self.assertTrue(first.startswith("task Parse-logs-v2 (files in tasks/Parse-logs-v2/)\nstatus: ok"), first)
        self.assertIn("one", first)

        second = run_tool("run_python_task", {"name": "Parse logs/v2", "code": "print('two')"}, self.config, max_output=10)
        self.assertIn('saved to "outputs/run_python_task--Parse-logs-v2.txt"', second)
        task_dir = self.ws / "tasks" / "Parse-logs-v2"
        self.assertEqual([d.name for d in (self.ws / "tasks").iterdir()], ["Parse-logs-v2"])
        self.assertEqual((task_dir / "script.py").read_text(encoding="utf-8"), "print('two')")
        self.assertEqual((task_dir / "stdout.txt").read_text(encoding="utf-8"), "two\n")
        self.assertTrue((task_dir / "kept.txt").exists())
        self.assertEqual(sorted(f.name for f in (task_dir / "previous" / "1").iterdir()),
                         ["result.json", "script.py", "stderr.txt", "stdout.txt"])
        self.assertEqual((task_dir / "previous" / "1" / "stdout.txt").read_text(encoding="utf-8"), "one\n")

    def test_only_the_most_recent_earlier_runs_are_kept_newest_first(self):
        runs = tool_tasks.KEEP_PREVIOUS + 3
        for i in range(1, runs + 1):
            tool_tasks.start_task(self.ws, "rot", f"print({i})", 10, self.config)
            self.wait_finished("rot")
        previous = self.ws / "tasks" / "rot" / "previous"
        kept = {d.name: (d / "stdout.txt").read_text(encoding="utf-8").strip() for d in previous.iterdir()}
        self.assertEqual(kept, {str(n): str(runs - n) for n in range(1, tool_tasks.KEEP_PREVIOUS + 1)})
        self.assertEqual((self.ws / "tasks" / "rot" / "stdout.txt").read_text(encoding="utf-8"), f"{runs}\n")

    def test_a_name_that_is_still_running_cannot_be_started_again(self):
        tool_tasks.start_task(self.ws, "slow", "import time\ntime.sleep(0.5)\nprint('done')", 10, self.config)
        with self.assertRaisesRegex(ValueError, "Task 'slow' is still running"):
            tool_tasks.start_task(self.ws, "slow", "print('again')", 10, self.config)
        self.assertEqual(tool_tasks.list_tasks(self.ws), [{"id": "slow", "status": "running"}])
        self.assertEqual(self.wait_finished("slow")["stdout"], "done\n")
        tool_tasks.start_task(self.ws, "slow", "print('again')", 10, self.config)
        self.assertEqual(self.wait_finished("slow")["stdout"], "again\n")

    def test_names_are_normalised_and_derived_from_the_code_when_missing(self):
        self.assertEqual(tool_tasks.task_name(" ../Parse logs: v2 ", "x"), "Parse-logs-v2")
        self.assertEqual(len(tool_tasks.task_name("n" * 200, "x")), tool_tasks.NAME_MAX)
        self.assertEqual(tool_tasks.task_name(None, "print(1)"), tool_tasks.task_name("", "print(1)"))
        self.assertNotEqual(tool_tasks.task_name(None, "print(1)"), tool_tasks.task_name(None, "print(2)"))
        with self.assertRaises(ValueError):
            tool_tasks.task_name("../..", "x")

    def test_task_cut_short_by_a_server_stop_is_reported_as_failed_not_running(self):
        task_dir = self.ws / "tasks" / "crashed"
        task_dir.mkdir(parents=True)
        (task_dir / "script.py").write_text("print('partial')", encoding="utf-8")
        (task_dir / "stdout.txt").write_text("partial\n", encoding="utf-8")

        result = tool_tasks.read_result(self.ws, "crashed")
        self.assertEqual((result["status"], result["ok"], result["stdout"]), ("finished", False, "partial\n"))
        self.assertIn("Interrupted", result["error"])
        self.assertEqual(tool_tasks.list_tasks(self.ws), [{"id": "crashed", "status": "finished"}])


class _FakeResponse:
    def __init__(self, status: int, body: str):
        self.status = status
        self._body = body.encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self, n: int = -1) -> bytes:
        return self._body


class WebSearchTests(unittest.TestCase):
    CONFIG = {"web_timeout": 1, "max_web_bytes": 100000}

    def search(self, status: int, body: str) -> str:
        with mock.patch.object(tool_web.urllib.request, "urlopen", return_value=_FakeResponse(status, body)):
            return run_tool("web_search", {"query": "llama.cpp"}, self.CONFIG)

    def test_anti_bot_challenge_is_an_error_not_an_empty_result(self):
        challenge = '<html><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div></html>'
        for status in (202, 200):
            with self.subTest(status=status), self.assertRaisesRegex(chat_tools.ToolError, "anti-bot challenge"):
                self.search(status, challenge)

    def test_genuinely_empty_result_page_still_reports_no_results(self):
        self.assertEqual(self.search(200, '<html><div class="no-results">No results.</div></html>'),
                         'No results found for "llama.cpp".')


if __name__ == "__main__":
    unittest.main()
