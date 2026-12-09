"""
context_budget.py — Keeps outgoing chat payloads under a character budget.

Used by the /v1/chat/completions proxy path in rado.py. Stale tool outputs are
stubbed first; if the payload is still too large, the oldest turns are dropped
in whole units so an assistant tool_calls message is never separated from its
tool responses.
"""

import json

TOOL_STUB = "[Tool output pruned to preserve context budget]"


def _msg_chars(msg: dict) -> int:
    content = msg.get("content") or ""
    if not isinstance(content, str):
        content = json.dumps(content, ensure_ascii=False)
    tool_calls = json.dumps(msg.get("tool_calls", ""), ensure_ascii=False)
    return len(content) + len(tool_calls)


def _protected_tool_indices(msgs: list, keep_rounds: int) -> set:
    """Indices of tool results belonging to the last `keep_rounds` assistant tool-call rounds."""
    protected = set()
    rounds = 0
    for i in range(len(msgs) - 1, -1, -1):
        role = msgs[i].get("role")
        if role == "tool":
            protected.add(i)
        elif role == "assistant" and msgs[i].get("tool_calls"):
            rounds += 1
            if rounds >= keep_rounds:
                break
    return protected


def enforce_context_budget(messages: list, max_chars: int, keep_recent_rounds: int = 3) -> list:
    if not messages or not all(isinstance(m, dict) for m in messages):
        return messages

    msgs = [dict(m) for m in messages]

    tool_indices = [i for i, m in enumerate(msgs) if m.get("role") == "tool"]
    protected = _protected_tool_indices(msgs, keep_recent_rounds)
    stale = [i for i in tool_indices if i not in protected]
    for idx in stale:
        if _msg_chars(msgs[idx]) > len(TOOL_STUB):
            msgs[idx]["content"] = TOOL_STUB

    head = [msgs[0]] if msgs[0].get("role") == "system" else []
    tail = msgs[len(head):]

    total = sum(_msg_chars(m) for m in head + tail)
    while total > max_chars and len(tail) > 1:
        total -= _msg_chars(tail.pop(0))
        # Drop orphaned tool responses left behind by the removed assistant turn.
        while len(tail) > 1 and tail[0].get("role") == "tool":
            total -= _msg_chars(tail.pop(0))

    return head + tail
