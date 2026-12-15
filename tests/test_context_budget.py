#!/usr/bin/env python3
"""Unit tests for the token budget.

Run: python3 -m unittest tests.test_context_budget   (from the repository root)
"""
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from tools import context_budget as cb

CONFIG = {"llama_url": "http://127.0.0.1:1"}


def cost(msg: dict) -> int:
    return msg.get("_tokens", 5)


def chat() -> list:
    """A system prompt, four tool-call rounds of 100-token results, and a final user message."""
    msgs = [{"role": "system", "content": "sys", "_tokens": 10}, {"role": "user", "content": "go", "_tokens": 10}]
    for i in range(4):
        msgs.append({"role": "assistant", "content": "", "_tokens": 10,
                     "tool_calls": [{"id": f"c{i}", "function": {"name": "t", "arguments": "{}"}}]})
        msgs.append({"role": "tool", "tool_call_id": f"c{i}", "content": f"result {i} " * 20, "_tokens": 100})
    msgs.append({"role": "user", "content": "last", "_tokens": 10})
    return msgs


class EnforceTests(unittest.TestCase):
    def test_payload_within_budget_is_returned_untouched(self):
        msgs = chat()
        self.assertIs(cb.enforce_context_budget(msgs, 470, cost), msgs)

    def test_over_budget_stubs_stale_tool_output_before_dropping_anything(self):
        msgs = chat()
        out = cb.enforce_context_budget(msgs, 469, cost)
        self.assertEqual(len(out), len(msgs))
        self.assertEqual([m["content"] == cb.TOOL_STUB for m in out if m["role"] == "tool"], [True, False, False, False])
        self.assertEqual(msgs[3]["content"], "result 0 " * 20)

    def test_still_over_budget_drops_oldest_turns_with_their_tool_results(self):
        out = cb.enforce_context_budget(chat(), 250, cost)
        self.assertEqual([m["role"] for m in out], ["system", "assistant", "tool", "assistant", "tool", "user"])
        self.assertEqual(out[1]["tool_calls"][0]["id"], out[2]["tool_call_id"])
        self.assertEqual(out[-1]["content"], "last")
        self.assertLessEqual(sum(cost(m) for m in out), 250)


class CountTests(unittest.TestCase):
    def setUp(self):
        cb._cache.clear()
        cb._n_ctx.clear()
        cb._retry_at = 0.0

    def test_budget_is_n_ctx_less_margin_reply_and_tools_and_absent_without_n_ctx(self):
        msgs = [{"role": "user", "content": "old", "_tokens": 500 - cb.MESSAGE_OVERHEAD_TOKENS},
                {"role": "user", "content": "new", "_tokens": 100 - cb.MESSAGE_OVERHEAD_TOKENS}]
        tools = [{"type": "function", "function": {"name": "t"}}]
        props = {"default_generation_settings": {"n_ctx": 1000}}
        # 1000 - 40 margin - 300 reply - 60 tools = 600: exactly the two messages.
        with mock.patch.object(cb, "_request", return_value=props) as request, \
                mock.patch.object(cb, "_tokenize", return_value=60), self.assertLogs("rado.context_budget", "INFO"):
            self.assertIs(cb.fit_messages(msgs, CONFIG, tools, 300), msgs)
            self.assertEqual(cb.fit_messages(msgs, CONFIG, tools, 301), msgs[1:])
            self.assertEqual(request.call_count, 1)

        cb._n_ctx.clear()
        with mock.patch.object(cb, "_request", return_value={"model_path": "m.gguf"}), \
                self.assertLogs("rado.context_budget", "INFO"):
            self.assertIsNone(cb.context_size(CONFIG))
            self.assertIs(cb.fit_messages(msgs, CONFIG, tools, 100_000), msgs)

    def test_failed_tokenize_falls_back_to_an_estimate_and_backs_off(self):
        with mock.patch.object(cb, "_tokenize", side_effect=OSError("refused")) as tokenize:
            with self.assertLogs("rado.context_budget", "WARNING"):
                self.assertIsNone(cb.count_tokens("abc", CONFIG))
            self.assertEqual(cb.message_tokens({"role": "user", "content": "x" * 30}, CONFIG),
                             10 + cb.MESSAGE_OVERHEAD_TOKENS)
            self.assertEqual(tokenize.call_count, 1)

    def test_counts_are_fetched_once_per_text_and_a_client_count_can_be_ignored(self):
        with mock.patch.object(cb, "_tokenize", return_value=7) as tokenize:
            msg = {"role": "user", "content": "hello", "_tokens": 999}
            self.assertEqual(cb.message_tokens(msg, CONFIG), 999 + cb.MESSAGE_OVERHEAD_TOKENS)
            self.assertEqual(cb.message_tokens(msg, CONFIG, use_cached=False), 7 + cb.MESSAGE_OVERHEAD_TOKENS)
            self.assertEqual(cb.message_tokens(msg, CONFIG, use_cached=False), 7 + cb.MESSAGE_OVERHEAD_TOKENS)
            self.assertEqual(tokenize.call_count, 1)


if __name__ == "__main__":
    unittest.main()
