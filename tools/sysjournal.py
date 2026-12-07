"""
Read-only wrapper around `journalctl --user -u <unit>` exposed as GET /api/journal.
Only units listed in CONFIG["journal_units"] (--journal-units) can be read.
"""

import re
import subprocess
import urllib.parse

SINCE_RE = re.compile(r"^[A-Za-z0-9 :.,+\-]{1,40}$")
DEFAULT_LINES = 200
MAX_LINES = 2000
TIMEOUT_S = 10


def read_journal(unit: str, lines: int, since: str = "") -> str:
    if since and not SINCE_RE.match(since):
        raise ValueError("Invalid 'since' value.")
    # Argument list, never a shell string.
    cmd = ["journalctl", "--user", "-u", unit, "-n", str(lines), "--no-pager", "-o", "short-iso"]
    if since:
        cmd += ["--since", since]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=TIMEOUT_S, check=False)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or f"journalctl exited with {proc.returncode}")
    return proc.stdout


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
    try:
        text = read_journal(unit, lines, since)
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
    handler.send_json(200, {"unit": unit, "lines": lines, "text": text})
    return True
