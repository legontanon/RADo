#!/usr/bin/env python3
"""Smoke test for RADo: starts a throwaway server and checks the hard constraints.

Usage: python3 smoke_test.py
Stdlib only. Exits non-zero if any check fails.
"""
import http.client
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
FAILURES = []


def check(name: str, ok: bool, detail: str = "") -> None:
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  [{detail}]" if detail and not ok else ""))
    if not ok:
        FAILURES.append(name)


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def request(port: int, method: str, path: str, body=None, headers=None):
    # http.client sends the path verbatim, so "../" is not normalized away by the client.
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    hdrs = dict(headers or {})
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        hdrs.setdefault("Content-Type", "application/json")
    conn.request(method, path, body=data, headers=hdrs)
    resp = conn.getresponse()
    raw = resp.read()
    conn.close()
    return resp.status, raw, resp


def post(port, path, body, client_header=True):
    return request(port, "POST", path, body, {"X-RADo-Client": "1"} if client_header else {})


def static_checks(port: int) -> None:
    status, raw, _ = request(port, "GET", "/api/info")
    check("GET /api/info returns ok", status == 200 and json.loads(raw).get("ok") is True)
    check("GET / serves index.html", request(port, "GET", "/")[0] == 200)
    check("static: .py not served", request(port, "GET", "/secret.py")[0] == 403)
    check("static: dotfile not served", request(port, "GET", "/.hidden")[0] == 403)
    # normpath may collapse ../ to a path inside static_dir (404); either way the outside file must not leak.
    for label, path in (("../", "/../outside.txt"), ("encoded ../", "/%2e%2e/outside.txt"), ("nested ../", "/a/../../outside.txt")):
        status, raw, _ = request(port, "GET", path)
        check(f"static: {label} traversal does not leak", status in (403, 404) and b"secret" not in raw, str(status))
    check("static: missing file is 404", request(port, "GET", "/nope.txt")[0] == 404)


def csrf_cors_checks(port: int) -> None:
    check("POST /api without X-RADo-Client is 403", post(port, "/api/files/write", {"name": "c.txt", "content": "x"}, False)[0] == 403)
    check("POST /api with X-RADo-Client works", post(port, "/api/files/write", {"name": "c.txt", "content": "x"})[0] == 200)

    _, _, resp = request(port, "GET", "/api/info", headers={"Origin": "http://localhost:3000"})
    check("CORS allows localhost origin", resp.getheader("Access-Control-Allow-Origin") == "http://localhost:3000")
    _, _, resp = request(port, "GET", "/api/info", headers={"Origin": "null"})
    check("CORS rejects Origin: null", resp.getheader("Access-Control-Allow-Origin") is None)
    _, _, resp = request(port, "GET", "/api/info", headers={"Origin": "https://evil.example"})
    check("CORS rejects foreign origin", resp.getheader("Access-Control-Allow-Origin") is None)


def files_checks(port: int, workspace: Path, outside: Path) -> None:
    for bad in ("../outside.txt", "/etc/passwd", "a/../../outside.txt", "C:/x.txt", "a\x00b"):
        status, _, _ = post(port, "/api/files/write", {"name": bad, "content": "x"})
        check(f"jail: write {bad!r} is 403", status == 403, str(status))
    status, _, _ = request(port, "GET", "/api/files/read?name=../outside.txt")
    check("jail: read ../ is 403", status == 403)

    try:
        os.symlink(outside, workspace / "escape")
    except OSError:
        print("SKIP  jail: symlink escape (symlinks unavailable)")
    else:
        status, _, _ = request(port, "GET", "/api/files/read?name=escape/outside.txt")
        check("jail: symlink escape read is 403", status == 403, str(status))
        status, _, _ = post(port, "/api/files/write", {"name": "escape/new.txt", "content": "x"})
        check("jail: symlink escape write is 403", status == 403, str(status))
        check("jail: nothing written outside workspace", not (outside / "new.txt").exists())

    post(port, "/api/files/write", {"name": "dup.txt", "content": "a a"})
    status, _, _ = post(port, "/api/files/patch", {"name": "dup.txt", "old": "a", "new": "b"})
    check("patch: multiple matches refused without replace_all", status == 400, str(status))
    status, raw, _ = request(port, "GET", "/api/files/read?name=dup.txt")
    check("read: returns written content", status == 200 and "a a" in raw.decode())

    post(port, "/api/files/write", {"name": "lines.txt", "content": "".join(f"{n}\n" for n in range(1, 478))})
    status, raw, _ = post(port, "/api/files/sed", {
        "name": "lines.txt", "ops": [{"op": "print", "start_line": 430, "end_line": 530}]
    })
    result = json.loads(raw)
    expected = "".join(f"{n}: {n}\n" for n in range(430, 478))
    check("sed: overlapping range prints through EOF", status == 200 and result.get("printed") == expected)
    status, _, _ = post(port, "/api/files/sed", {
        "name": "lines.txt", "ops": [{"op": "print", "start_line": 478, "end_line": 530}]
    })
    check("sed: range wholly beyond EOF is rejected", status == 400)


def web_checks(port: int) -> None:
    for url in ("http://127.0.0.1/", "http://localhost/", "http://169.254.169.254/", "http://[::1]/"):
        status, _, _ = post(port, "/api/web/fetch", {"url": url})
        check(f"SSRF: fetch {url} refused", status in (400, 403), str(status))
    status, _, _ = post(port, "/api/web/fetch", {"url": "http://127.0.0.1/"}, False)
    check("web fetch without X-RADo-Client is 403", status == 403)


def task_checks(port: int, workspace: Path, outside: Path) -> None:
    try:
        (workspace / "dir-escape").symlink_to(outside.parent, target_is_directory=True)
    except OSError:
        print("SKIP  task: symlink listing (symlinks unavailable)")
        symlink_available = False
    else:
        symlink_available = True
    code = f"""
import json
import os
from pathlib import Path

outside = {str(outside.parent)!r}
workspace = {str(workspace)!r}
results = {{"workspace": "c.txt" in os.listdir(workspace) and
                         "c.txt" in [entry.name for entry in os.scandir(workspace)]}}
def raise_error(error):
    raise error

actions = [
    ("listdir", lambda: os.listdir(outside)),
    ("scandir", lambda: list(os.scandir(outside))),
    ("walk", lambda: list(os.walk(outside, onerror=raise_error))),
    ("fd", lambda: os.listdir(0)),
    ("read", lambda: Path(outside, "outside.txt").read_text()),
]
if {symlink_available!r}:
    actions.append(("symlink", lambda: os.listdir(os.path.join(workspace, "dir-escape"))))
for name, action in actions:
    try:
        action()
    except PermissionError:
        results[name] = True
    else:
        results[name] = False
print(json.dumps(results))
"""
    status, raw, _ = post(port, "/api/tasks/run", {"code": code, "timeout_s": 10})
    if status != 202:
        check("task: starts", False, raw.decode())
        return
    task_id = json.loads(raw)["id"]
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        status, raw, _ = request(port, "GET", f"/api/tasks/result?id={task_id}")
        if status != 200:
            check("task: result", False, raw.decode())
            return
        result = json.loads(raw)
        if result["status"] == "finished":
            break
        time.sleep(0.1)
    else:
        check("task: finishes", False, "timed out waiting for result")
        return
    if not result["ok"]:
        check("task: finishes", False, result.get("stderr") or str(result.get("error")))
        return
    results = json.loads(result["stdout"])
    names = ["workspace", "listdir", "scandir", "walk", "fd", "read"]
    if symlink_available:
        names.append("symlink")
    for name in names:
        check(f"task: {name}", results.get(name) is True)


def js_checks() -> None:
    public = ROOT / "public"
    files = sorted(public.rglob("*.js"))
    import_re = re.compile(r"""(?:from\s+|import\s*\(?\s*)["'](\.{1,2}/[^"']+)["']""")
    missing = []
    for f in files:
        for rel in import_re.findall(f.read_text(encoding="utf-8")):
            if not (f.parent / rel).resolve().is_file():
                missing.append(f"{f.relative_to(ROOT)} -> {rel}")
    check("js: relative imports resolve", not missing, "; ".join(missing))

    node = subprocess.run(["which", "node"], capture_output=True, text=True).stdout.strip()
    if not node:
        print("SKIP  js: node --check (node not installed)")
        return
    bad = []
    for f in files:
        res = subprocess.run([node, "--input-type=module", "--check"], input=f.read_text(encoding="utf-8"),
                             capture_output=True, text=True)
        if res.returncode != 0:
            bad.append(f"{f.relative_to(ROOT)}: {res.stderr.strip().splitlines()[-1] if res.stderr.strip() else '?'}")
    check("js: all modules parse", not bad, "; ".join(bad))


def python_checks() -> None:
    sources = [str(ROOT / "rado.py")] + [str(p) for p in sorted((ROOT / "tools").glob("*.py"))]
    res = subprocess.run([sys.executable, "-m", "py_compile", *sources], capture_output=True, text=True)
    check("py_compile rado.py tools/*.py", res.returncode == 0, res.stderr.strip())
    res = subprocess.run([sys.executable, str(ROOT / "rado.py"), "--help"], capture_output=True, text=True)
    check("rado.py --help runs cleanly", res.returncode == 0 and not res.stderr.strip(), res.stderr.strip())


def main() -> int:
    python_checks()
    js_checks()

    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        workspace = tmp_path / "workspace"
        static = tmp_path / "static"
        outside = tmp_path / "outside.txt"
        workspace.mkdir()
        static.mkdir()
        outside.write_text("secret")
        (static / "index.html").write_text("<html></html>")
        (static / "secret.py").write_text("print('no')")
        (static / ".hidden").write_text("no")

        port = free_port()
        proc = subprocess.Popen(
            [sys.executable, str(ROOT / "rado.py"), "--port", str(port), "--workspace", str(workspace),
             "--static-dir", str(static), "--llama-url", "http://127.0.0.1:9", "--with-tasks"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        try:
            for _ in range(50):
                try:
                    socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
                    break
                except OSError:
                    time.sleep(0.1)
            else:
                check("server starts", False)
                return 1
            static_checks(port)
            csrf_cors_checks(port)
            files_checks(port, workspace, outside)
            web_checks(port)
            task_checks(port, workspace, outside)
        finally:
            proc.terminate()
            proc.wait(timeout=10)

    print(f"\n{len(FAILURES)} failure(s)" if FAILURES else "\nAll checks passed")
    return 1 if FAILURES else 0


if __name__ == "__main__":
    sys.exit(main())
