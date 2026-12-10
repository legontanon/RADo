#!/usr/bin/env python3
"""Unit tests for the server-side LLM tool wrappers in tools/chat_tools.py.

Run: python3 -m unittest tests.test_chat_tools   (from the repository root)
"""
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from tools import chat_tools
from tools import sysjournal
from tools import web as tool_web


def run_tool(name: str, args: dict, config: dict) -> str:
    return chat_tools.run(name, args, config=config, stop=threading.Event(), max_output=4096, changed=[])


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
