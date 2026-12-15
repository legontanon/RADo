"""
context_budget.py — Keeps outgoing chat payloads under a token budget.

Used by server-side chats (tools/chats.py) and the /v1/chat/completions proxy path in rado.py.

    history budget = n_ctx of one llama-server slot   (read from /props, never guessed)
                   - max tokens per turn              (thinking + reply + tool-call JSON; 0 reserves nothing)
                   - fixed overhead                   (system prompt, tool schemas, template framing)
                   - safety margin                    (SAFETY_MARGIN of n_ctx)

Without an n_ctx from llama-server there is no budget and payloads pass through. Token counts come
from llama-server's /tokenize; while it does not answer, they are estimated from the text length.
A payload over budget has its stale tool outputs stubbed first; if it is still too large, the oldest
turns are dropped in whole units so an assistant tool_calls message is never separated from its
tool responses.
"""

import collections
import hashlib
import http.client
import json
import logging
import threading
import time
import urllib.parse

TOOL_STUB = "[Tool output pruned to preserve context budget]"
MESSAGE_OVERHEAD_TOKENS = 8  # role markers and separators the chat template puts around each message
ESTIMATE_CHARS_PER_TOKEN = 3  # used only without /tokenize; dense code runs near 2.6, prose near 4
SAFETY_MARGIN = 0.04  # covers what is approximated: template framing and how the template renders tool schemas
UPSTREAM_TIMEOUT_S = 10
TOKENIZE_RETRY_S = 60
PROPS_TTL_S = 60
CACHE_ENTRIES = 4096
MAX_RESPONSE_BYTES = 16 * 1024 * 1024

_fallback_log = logging.getLogger("rado.context_budget")
_lock = threading.Lock()
_cache: "collections.OrderedDict[tuple, int]" = collections.OrderedDict()
_retry_at = 0.0
_n_ctx: dict[str, tuple[int | None, float]] = {}  # llama_url -> (n_ctx, time it was read)


def _log(config: dict, level: int, msg: str) -> None:
    emit = config.get("log")
    if emit:
        emit(level, msg)
    else:
        _fallback_log.log(level, msg)


def _request(config: dict, method: str, path: str, payload: dict | None = None):
    """Calls llama-server and returns the parsed JSON body. Raises OSError, HTTPException or ValueError."""
    upstream = urllib.parse.urlparse(config["llama_url"])
    secure = upstream.scheme == "https"
    conn_cls = http.client.HTTPSConnection if secure else http.client.HTTPConnection
    conn = conn_cls(upstream.hostname, upstream.port or (443 if secure else 80), timeout=UPSTREAM_TIMEOUT_S)
    headers = {}
    if config.get("api_key"):
        headers["Authorization"] = f"Bearer {config['api_key']}"
    body = None
    if payload is not None:
        body = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    try:
        conn.request(method, path, body=body, headers=headers)
        resp = conn.getresponse()
        raw = resp.read(MAX_RESPONSE_BYTES + 1)
        if resp.status != 200:
            raise ValueError(f"HTTP {resp.status}")
        if len(raw) > MAX_RESPONSE_BYTES:
            raise ValueError("the response exceeds the size limit")
        return json.loads(raw)
    finally:
        conn.close()


def context_size(config: dict) -> int | None:
    """Context of one llama-server slot in tokens (`default_generation_settings.n_ctx` from /props),
    or None when the upstream does not report one. Re-read every PROPS_TTL_S seconds."""
    url = config["llama_url"]
    with _lock:
        known = _n_ctx.get(url)
    if known and time.monotonic() - known[1] < PROPS_TTL_S:
        return known[0]
    n_ctx, why = None, "no default_generation_settings.n_ctx"
    try:
        props = _request(config, "GET", "/props")
        settings = props.get("default_generation_settings") if isinstance(props, dict) else None
        value = settings.get("n_ctx") if isinstance(settings, dict) else None
        if isinstance(value, int) and not isinstance(value, bool) and value > 0:
            n_ctx = value
    except (OSError, http.client.HTTPException, ValueError) as exc:
        why = str(exc)
    with _lock:
        _n_ctx[url] = (n_ctx, time.monotonic())
    if not known or known[0] != n_ctx:
        _log(config, logging.INFO, f"[context-budget] llama-server context is {n_ctx} tokens per slot" if n_ctx else
             f"[context-budget] no context size from llama-server /props ({why}); chat payloads are not pruned")
    return n_ctx


def _tokenize(text: str, config: dict) -> int:
    data = _request(config, "POST", "/tokenize", {"content": text, "add_special": False})
    tokens = data.get("tokens") if isinstance(data, dict) else None
    if not isinstance(tokens, list):
        raise ValueError("the response has no `tokens` list")
    return len(tokens)


def count_tokens(text: str, config: dict) -> int | None:
    """Exact token count of `text` from llama-server's /tokenize, or None while it is unavailable."""
    global _retry_at
    if not text:
        return 0
    key = (config["llama_url"], hashlib.sha256(text.encode("utf-8", "surrogatepass")).digest())
    with _lock:
        if key in _cache:
            _cache.move_to_end(key)
            return _cache[key]
        if time.monotonic() < _retry_at:
            return None
    try:
        count = _tokenize(text, config)
    except (OSError, http.client.HTTPException, ValueError) as exc:
        with _lock:
            _retry_at = time.monotonic() + TOKENIZE_RETRY_S
        _log(config, logging.WARNING,
             f"[context-budget] /tokenize failed ({exc}); estimating token counts for {TOKENIZE_RETRY_S}s")
        return None
    with _lock:
        _cache[key] = count
        while len(_cache) > CACHE_ENTRIES:
            _cache.popitem(last=False)
    return count


def estimate_tokens(text: str) -> int:
    return -(-len(text) // ESTIMATE_CHARS_PER_TOKEN)


def text_tokens(text: str, config: dict) -> int:
    count = count_tokens(text, config)
    return estimate_tokens(text) if count is None else count


def message_text(msg: dict) -> str:
    """The text a message adds to the prompt: its content plus any tool-call JSON."""
    content = msg.get("content") or ""
    if not isinstance(content, str):
        content = json.dumps(content, ensure_ascii=False)
    calls = msg.get("tool_calls")
    return content + json.dumps(calls, ensure_ascii=False) if calls else content


def cached_tokens(msg: dict) -> int | None:
    """The count stored on a message as `_tokens`, or None when it has none."""
    count = msg.get("_tokens")
    return count if isinstance(count, int) and not isinstance(count, bool) and count >= 0 else None


def message_tokens(msg: dict, config: dict, *, use_cached: bool = True) -> int:
    """Prompt tokens one message takes: its stored `_tokens` when trusted, else /tokenize, else an estimate."""
    count = cached_tokens(msg) if use_cached else None
    if count is None:
        count = text_tokens(message_text(msg), config)
    return count + MESSAGE_OVERHEAD_TOKENS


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


def enforce_context_budget(messages: list, max_tokens: int, cost, keep_recent_rounds: int = 3) -> list:
    """Returns `messages` pruned to `max_tokens`, where `cost(msg)` is the tokens one message takes.
    A payload that already fits is returned unchanged."""
    if not messages or not all(isinstance(m, dict) for m in messages):
        return messages
    costs = [cost(m) for m in messages]
    if sum(costs) <= max_tokens:
        return messages

    msgs = [dict(m) for m in messages]
    protected = _protected_tool_indices(msgs, keep_recent_rounds)
    for i, m in enumerate(msgs):
        if m.get("role") == "tool" and i not in protected and len(message_text(m)) > len(TOOL_STUB):
            m["content"] = TOOL_STUB
            m.pop("_tokens", None)  # that count was for the full output
            costs[i] = cost(m)

    head = 1 if msgs[0].get("role") == "system" else 0
    start, last = head, len(msgs) - 1
    total = sum(costs)
    while total > max_tokens and start < last:
        total -= costs[start]
        start += 1
        # Drop orphaned tool responses left behind by the removed assistant turn.
        while start < last and msgs[start].get("role") == "tool":
            total -= costs[start]
            start += 1
    return msgs[:head] + msgs[start:]


def fit_messages(messages: list, config: dict, tools=None, reply_tokens: int = 0, *, use_cached: bool = True) -> list:
    """Prunes a chat payload to the history budget described at the top of this module. `reply_tokens` is the
    most the model may generate this turn (0 reserves nothing). Returns `messages` unchanged when it fits or when
    llama-server reports no context size. Pass use_cached=False for payloads from outside the chat store, whose
    `_tokens` cannot be trusted."""
    n_ctx = context_size(config)
    if n_ctx is None:
        return messages
    budget = n_ctx - int(n_ctx * SAFETY_MARGIN) - max(0, reply_tokens)
    if tools:
        budget -= text_tokens(json.dumps(tools, ensure_ascii=False), config)
    pruned = enforce_context_budget(messages, budget, lambda m: message_tokens(m, config, use_cached=use_cached))
    if pruned != messages:
        _log(config, logging.INFO, f"[context-budget] pruned chat payload: {len(messages)} -> {len(pruned)} messages "
                                   f"(history budget {budget} of {n_ctx} tokens)")
    return pruned
