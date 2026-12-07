"""
Read-only wrapper around `journalctl --user -u <unit>` exposed as GET /api/journal.
Only units listed in CONFIG["journal_units"] (--journal-units) can be read.
"""

import re
import subprocess
import urllib.parse

SINCE_RE = re.compile(r"^[A-Za-z0-9 :.,+\-]{1,40}$")
PRIORITIES = ("emerg", "alert", "crit", "err", "warning", "notice", "info", "debug")
GREP_MAX_CHARS = 200
DEFAULT_LINES = 200
MAX_LINES = 2000
TIMEOUT_S = 10
SAMPLE_LINES = 5


def read_journal(unit: str, since: str = "", priority: str = "", grep: str = "") -> list[str]:
    """Return every matching journal line (not capped) so totals are exact."""
    if since and not SINCE_RE.match(since):
        raise ValueError("Invalid 'since' value.")
    if priority and priority not in PRIORITIES:
        raise ValueError(f"'priority' must be one of: {', '.join(PRIORITIES)}.")
    if len(grep) > GREP_MAX_CHARS:
        raise ValueError(f"'grep' must be at most {GREP_MAX_CHARS} characters.")
    # The regex is applied here rather than with `journalctl -g`, whose PCRE2 and exit-status behavior varies by build.
    pattern = None
    if grep:
        try:
            pattern = re.compile(grep)
        except re.error as exc:
            raise ValueError(f"Invalid 'grep' regex: {exc}.") from exc
    # Argument list, never a shell string.
    cmd = ["journalctl", "--user", "-u", unit, "--no-pager", "-o", "short-iso"]
    if since:
        cmd += ["--since", since]
    if priority:
        cmd += ["-p", priority]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=TIMEOUT_S, check=False)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or f"journalctl exited with {proc.returncode}")
    # journalctl prints "-- No entries --" style markers; they are not log lines.
    lines = [line for line in proc.stdout.splitlines() if line and not line.startswith("-- ")]
    if pattern is not None:
        lines = [line for line in lines if pattern.search(line)]
    return lines


def handle_get(handler, path: str, query_str: str, config: dict) -> bool:
    if path != "/api/journal":
        return False
    allowed = config.get("journal_units", [])
    qs = urllib.parse.parse_qs(query_str)
    unit = (qs.get("unit") or [allowed[0] if allowed else ""])[0]
    if unit not in allowed:
        handler.send_json(403, {"error": f"Unit '{unit}' is not allowed. Allowed: {', '.join(allowed) or 'none'}."})
        return True
    try:
        lines = max(1, min(MAX_LINES, int((qs.get("lines") or [str(DEFAULT_LINES)])[0] or DEFAULT_LINES)))
    except ValueError:
        handler.send_json(400, {"error": "'lines' must be an integer."})
        return True
    since = (qs.get("since") or [""])[0]
    priority = (qs.get("priority") or [""])[0]
    grep = (qs.get("grep") or [""])[0]
    if grep and (qs.get("ignore_case") or ["0"])[0] in ("1", "true"):
        # Inline flag at the start of the pattern: case-insensitive match.
        grep = "(?i)" + grep
    mode = (qs.get("mode") or ["lines"])[0]
    if mode not in ("lines", "count"):
        handler.send_json(400, {"error": "'mode' must be 'lines' or 'count'."})
        return True
    try:
        matches = read_journal(unit, since, priority, grep)
    except ValueError as exc:
        handler.send_json(400, {"error": str(exc)})
        return True
    except FileNotFoundError:
        handler.send_json(503, {"error": "journalctl is not available on this system."})
        return True
    except subprocess.TimeoutExpired:
        handler.send_json(504, {"error": "journalctl timed out."})
        return True
    except RuntimeError as exc:
        handler.send_json(502, {"error": str(exc)})
        return True
    if mode == "count":
        handler.send_json(200, {
            "unit": unit,
            "total": len(matches),
            "by_unit": {unit: len(matches)},
            "sample": matches[:SAMPLE_LINES],
        })
        return True
    tail = matches[-lines:]
    handler.send_json(200, {
        "unit": unit,
        "lines": len(tail),
        "total_matches": len(matches),
        "truncated": len(matches) > len(tail),
        "text": "\n".join(tail),
    })
    return True
