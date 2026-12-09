"""
trace.py — Registry of server-side debug tracepoints, switchable at runtime.

Tracepoints are off by default. The --trace-* CLI flags only seed the initial state; any tracepoint
can be toggled while the server runs through `POST /api/trace` (browser console: `dbg.trace(...)`).

Add a tracepoint by listing it in TRACEPOINTS and guarding its logging with `is_on(config, name)`.
"""

TRACEPOINTS = {
    "tools": "Tool names, descriptions and parameter descriptions in each chat request sent to llama-server.",
    "tool-args": "Raw tool-call argument JSON exactly as streamed by llama-server, before parsing.",
}


def init(config: dict, enabled=()) -> None:
    config["traces"] = {name: name in enabled for name in TRACEPOINTS}


def is_on(config: dict, name: str) -> bool:
    return bool((config.get("traces") or {}).get(name))


def _listing(config: dict) -> dict:
    return {"tracepoints": [{"name": n, "enabled": is_on(config, n), "description": d} for n, d in TRACEPOINTS.items()]}


def handle_get(handler, path: str, query_str: str, config: dict) -> bool:
    if path != "/api/trace":
        return False
    handler.send_json(200, _listing(config))
    return True


def handle_post(handler, path: str, query_str: str, config: dict) -> bool:
    if path != "/api/trace":
        return False
    body = handler.read_json_body()
    name, enabled = body.get("name"), body.get("enabled")
    if not isinstance(enabled, bool):
        raise ValueError("`enabled` must be a boolean.")
    if name != "*" and name not in TRACEPOINTS:
        raise ValueError(f"Unknown tracepoint '{name}'. Known: {', '.join(TRACEPOINTS)} (or '*').")
    for n in TRACEPOINTS if name == "*" else [name]:
        config["traces"][n] = enabled
    handler.send_json(200, _listing(config))
    return True
