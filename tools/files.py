"""
proxy_tools_files.py — Autonomous jailed workspace filesystem tool collection for middleman.py.
"""

import datetime
import difflib
import hashlib
import json
import mimetypes
import os
import re
import shutil
import time
import urllib.parse
from pathlib import Path

from tools.jail import JailError, rel_posix, resolve_jailed_path

WATCH_INTERVAL_S = 3.0


def guess_mime(name: str) -> str:
    low = name.lower()
    if low.endswith((".js", ".mjs")):
        return "application/javascript; charset=utf-8"
    if low.endswith(".css"):
        return "text/css; charset=utf-8"
    if low.endswith((".md", ".markdown")):
        return "text/markdown; charset=utf-8"
    if low.endswith((".log", ".toml", ".yaml", ".yml", ".ini", ".env")):
        return "text/plain; charset=utf-8"
    mime, _ = mimetypes.guess_type(name)
    return mime or "text/plain; charset=utf-8"


def list_workspace_files(workspace: Path) -> list:
    root = workspace.resolve()
    items = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in (".git", "__pycache__")]
        for fname in filenames:
            full = Path(dirpath) / fname
            if full.is_symlink():
                try:
                    full.resolve().relative_to(root)
                except ValueError:
                    continue
            try:
                st = full.stat()
            except OSError:
                continue
            rname = full.relative_to(root).as_posix()
            items.append({
                "name": rname,
                "size": st.st_size,
                "type": guess_mime(rname),
                "updatedAt": int(st.st_mtime * 1000),
            })
    items.sort(key=lambda x: x["updatedAt"], reverse=True)
    return items


def list_workspace_directories(workspace: Path) -> list[str]:
    root = workspace.resolve()
    directories = []
    for dirpath, dirnames, _ in os.walk(root):
        dirnames[:] = [
            name for name in dirnames
            if name not in (".git", "__pycache__") and not (Path(dirpath) / name).is_symlink()
        ]
        for dirname in dirnames:
            directories.append((Path(dirpath) / dirname).relative_to(root).as_posix())
    return sorted(directories)


SUGGEST_CUTOFF = 0.6


def closest_names(name: str, candidates: list[str], limit: int = 3) -> list[str]:
    """Existing names most similar to `name`, best first. Case is ignored, and a matching
    basename counts even when the directory part is wrong or missing."""
    wanted = str(name).strip().replace("\\", "/").casefold()
    full = difflib.SequenceMatcher(b=wanted, autojunk=False)
    base = difflib.SequenceMatcher(b=wanted.rsplit("/", 1)[-1], autojunk=False)
    scored = []
    for cand in candidates:
        low = cand.casefold()
        full.set_seq1(low)
        base.set_seq1(low.rsplit("/", 1)[-1])
        score = max(
            m.ratio() if m.real_quick_ratio() >= SUGGEST_CUTOFF and m.quick_ratio() >= SUGGEST_CUTOFF else 0.0
            for m in (full, base)
        )
        if score >= SUGGEST_CUTOFF:
            scored.append((score, cand))
    scored.sort(key=lambda item: item[0], reverse=True)
    return [cand for _, cand in scored[:limit]]


def not_found(workspace: Path, name: str, kind: str = "File") -> str:
    """Not-found error text that names the closest existing paths, so a wrong name can be corrected in one step."""
    if kind == "Directory":
        existing = list_workspace_directories(workspace)
    else:
        existing = [item["name"] for item in list_workspace_files(workspace)]
    close = closest_names(name, existing)
    hint = " Did you mean: " + ", ".join(f"'{c}'" for c in close) + "?" if close else ""
    return f"{kind} '{name}' not found.{hint}"


# =============================================================================
# AUTONOMOUS ROUTE DISPATCH (called by middleman.py)
# =============================================================================
def _int_field(op: dict, key: str, i: int) -> int:
    value = op.get(key)
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"Op #{i}: `{key}` must be an integer.")
    return value


def _line_range(op: dict, total: int, i: int, default_all: bool) -> tuple[int, int]:
    if default_all:
        start = _int_field(op, "start_line", i) if "start_line" in op else 1
        end = _int_field(op, "end_line", i) if "end_line" in op else total
    else:
        if "start_line" not in op:
            raise ValueError(f"Op #{i}: `start_line` is required.")
        start = _int_field(op, "start_line", i)
        end = _int_field(op, "end_line", i) if "end_line" in op else start
    if total == 0 and default_all:
        return 1, 0
    if not 1 <= start <= total or end < start:
        raise ValueError(f"Op #{i}: line range {start}-{end} is outside the file (it has {total} lines).")
    return start, min(end, total)


def _text_lines(text: str, i: int) -> list[str]:
    if not isinstance(text, str):
        raise ValueError(f"Op #{i}: `text` must be a string.")
    if text and not text.endswith("\n"):
        text += "\n"
    return text.splitlines(keepends=True)


def apply_sed_ops(text: str, ops: list) -> tuple[str, str]:
    """Apply sed-style ops in order. Line numbers are 1-based and refer to the file as edited so far.

    Returns (updated_text, printed), where printed holds the output of any `print` ops.
    """
    lines = text.splitlines(keepends=True)
    printed: list[str] = []
    for i, op in enumerate(ops, 1):
        if not isinstance(op, dict):
            raise ValueError(f"Op #{i} must be an object.")
        kind = op.get("op")

        if kind == "print":
            start, end = _line_range(op, len(lines), i, default_all=True)
            printed.extend(f"{n}: {lines[n - 1].rstrip('\n')}\n" for n in range(start, end + 1))

        elif kind == "substitute":
            pattern = op.get("pattern")
            replacement = op.get("replacement")
            if not isinstance(pattern, str) or not pattern:
                raise ValueError(f"Op #{i}: `pattern` must be a non-empty string.")
            if not isinstance(replacement, str):
                raise ValueError(f"Op #{i}: `replacement` must be a string.")
            try:
                rx = re.compile(pattern, re.IGNORECASE if op.get("ignore_case") else 0)
            except re.error as exc:
                raise ValueError(f"Op #{i}: invalid regex: {exc}") from exc
            count = 0 if op.get("global") else 1
            start, end = _line_range(op, len(lines), i, default_all=True)
            for n in range(start - 1, end):
                lines[n] = rx.sub(replacement, lines[n], count=count)

        elif kind == "delete":
            start, end = _line_range(op, len(lines), i, default_all=False)
            del lines[start - 1:end]

        elif kind == "replace":
            start, end = _line_range(op, len(lines), i, default_all=False)
            lines[start - 1:end] = _text_lines(op.get("text"), i)

        elif kind == "insert":
            after = _int_field(op, "after_line", i) if "after_line" in op else None
            if after is None or not 0 <= after <= len(lines):
                raise ValueError(f"Op #{i}: `after_line` must be between 0 and {len(lines)}.")
            new_lines = _text_lines(op.get("text"), i)
            if after == len(lines) and lines and not lines[-1].endswith("\n"):
                lines[-1] += "\n"
            lines[after:after] = new_lines

        else:
            raise ValueError(f"Op #{i}: unknown op '{kind}'. Use print, substitute, delete, replace, or insert.")
    return "".join(lines), "".join(printed)


def workspace_fingerprint(workspace: Path) -> str:
    """Hash of workspace files and directories; changes whenever either listing changes."""
    h = hashlib.sha256()
    for item in list_workspace_files(workspace):
        h.update(f"file\0{item['name']}\0{item['size']}\0{item['updatedAt']}\n".encode("utf-8"))
    for directory in list_workspace_directories(workspace):
        h.update(f"dir\0{directory}\n".encode("utf-8"))
    return h.hexdigest()


def stream_workspace_events(handler, workspace: Path, interval_s: float = WATCH_INTERVAL_S) -> None:
    """Server-Sent Events: send a 'files' event whenever the workspace fingerprint changes.

    Runs in the request's own thread until the client disconnects.
    """
    handler.send_response(200)
    handler.send_cors_headers()
    handler.send_header("Content-Type", "text/event-stream; charset=utf-8")
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Connection", "close")
    handler.end_headers()
    handler.close_connection = True

    last = workspace_fingerprint(workspace)
    try:
        while True:
            time.sleep(interval_s)
            current = workspace_fingerprint(workspace)
            if current != last:
                last = current
                handler.wfile.write(f"event: files\ndata: {json.dumps({'fingerprint': current})}\n\n".encode("utf-8"))
            else:
                handler.wfile.write(b": keep-alive\n\n")
            handler.wfile.flush()
    except (BrokenPipeError, ConnectionResetError, OSError):
        return


def handle_get(handler, path: str, query_str: str, config: dict) -> bool:
    ws = config["workspace"]
    if path == "/api/files":
        handler.send_json(200, {"files": list_workspace_files(ws)})
        return True

    if path == "/api/files/directories":
        handler.send_json(200, {"directories": list_workspace_directories(ws)})
        return True

    if path == "/api/files/events":
        stream_workspace_events(handler, ws)
        return True

    if path == "/api/files/read":
        qs = urllib.parse.parse_qs(query_str)
        name = (qs.get("name") or [""])[0]
        offset = max(0, int((qs.get("offset") or ["0"])[0] or "0"))
        max_chars = max(1, min(100000, int((qs.get("max_chars") or ["24000"])[0] or "24000")))
        start_line_raw = (qs.get("start_line") or [""])[0]
        end_line_raw = (qs.get("end_line") or [""])[0]

        target = resolve_jailed_path(ws, name)
        if not target.exists():
            handler.send_json(404, {"error": not_found(ws, name)})
            return True

        text = target.read_text(encoding="utf-8", errors="replace")
        lines = text.splitlines(keepends=True)
        total_lines = len(lines)

        if start_line_raw or end_line_raw:
            s_line = max(1, int(start_line_raw or "1"))
            e_line = min(total_lines, int(end_line_raw or str(total_lines))) if total_lines else 0
            selected = "".join(lines[s_line - 1 : e_line]) if total_lines and s_line <= e_line else ""
            truncated = len(selected) > max_chars
            chunk = selected[:max_chars] if truncated else selected
            handler.send_json(200, {
                "name": rel_posix(ws, target),
                "mode": "lines",
                "content": chunk,
                "start_line": s_line,
                "end_line": e_line,
                "total_lines": total_lines,
                "total_chars": len(text),
                "truncated": truncated or (e_line < total_lines),
                "next_line": e_line + 1 if e_line < total_lines else None,
            })
            return True

        chunk = text[offset : offset + max_chars]
        handler.send_json(200, {
            "name": rel_posix(ws, target),
            "mode": "chars",
            "content": chunk,
            "offset": offset,
            "total_lines": total_lines,
            "total_chars": len(text),
            "truncated": offset + max_chars < len(text),
            "next_offset": offset + max_chars if offset + max_chars < len(text) else None,
        })
        return True

    if path == "/api/files/raw":
        qs = urllib.parse.parse_qs(query_str)
        name = (qs.get("name") or [""])[0]
        download = (qs.get("download") or ["0"])[0] in ("1", "true", "yes")
        target = resolve_jailed_path(ws, name)
        if not target.exists():
            handler.send_json(404, {"error": not_found(ws, name)})
            return True
        data = target.read_bytes()
        handler.send_response(200)
        handler.send_cors_headers()
        handler.send_header("Content-Type", guess_mime(target.name))
        handler.send_header("Content-Length", str(len(data)))
        handler.send_header("Cache-Control", "no-store")
        if download:
            safe_fname = target.name.replace('"', "_")
            handler.send_header("Content-Disposition", f'attachment; filename="{safe_fname}"')
        handler.end_headers()
        handler.wfile.write(data)
        return True

    return False


def handle_post(handler, path: str, query_str: str, config: dict) -> bool:
    ws = config["workspace"]

    if path == "/api/files/upload":
        qs = urllib.parse.parse_qs(query_str)
        name = (qs.get("name") or [""])[0] or handler.headers.get("X-Filename", "")
        target = resolve_jailed_path(ws, name)
        raw = handler.read_body()
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(raw)
        st = target.stat()
        handler.send_json(200, {
            "name": rel_posix(ws, target),
            "size": st.st_size,
            "type": guess_mime(target.name),
            "updatedAt": int(st.st_mtime * 1000),
        })
        return True

    if path == "/api/files/write":
        body = handler.read_json_body()
        name = body.get("name", "")
        content = body.get("content")
        if not isinstance(content, str):
            raise ValueError("`content` must be a string.")
        target = resolve_jailed_path(ws, name)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        st = target.stat()
        handler.send_json(200, {
            "name": rel_posix(ws, target),
            "size": st.st_size,
            "type": body.get("type") or guess_mime(target.name),
            "updatedAt": int(st.st_mtime * 1000),
        })
        return True

    if path == "/api/files/mkdir":
        body = handler.read_json_body()
        name = body.get("name", "")
        target = resolve_jailed_path(ws, name, allow_dir=True)
        if target.exists():
            raise ValueError(f"Directory '{name}' already exists.")
        try:
            target.mkdir(parents=True, exist_ok=False)
        except (FileExistsError, NotADirectoryError) as exc:
            raise ValueError(f"Directory '{name}' already exists or its parent is not a directory.") from exc
        handler.send_json(200, {"name": rel_posix(ws, target)})
        return True

    if path == "/api/files/patch":
        body = handler.read_json_body()
        name = body.get("name", "")
        find = body.get("find")
        replace = body.get("replace")
        replace_all = bool(body.get("replace_all", False))
        if not isinstance(find, str) or not find:
            raise ValueError("`find` must be a non-empty string.")
        if not isinstance(replace, str):
            raise ValueError("`replace` must be a string.")
        target = resolve_jailed_path(ws, name)
        if not target.exists():
            raise FileNotFoundError(not_found(ws, name))
        orig = target.read_text(encoding="utf-8", errors="replace")
        count = orig.count(find)
        if count == 0:
            raise ValueError(f"Substring not found in '{name}'.")
        if count > 1 and not replace_all:
            raise ValueError(f"Found {count} matches in '{name}'. Provide more context or set replace_all=true.")
        updated = orig.replace(find, replace) if replace_all else orig.replace(find, replace, 1)
        target.write_text(updated, encoding="utf-8")
        st = target.stat()
        handler.send_json(200, {
            "name": rel_posix(ws, target),
            "replacements": count if replace_all else 1,
            "size": st.st_size,
            "updatedAt": int(st.st_mtime * 1000),
        })
        return True

    if path == "/api/files/sed":
        body = handler.read_json_body()
        name = body.get("name", "")
        ops = body.get("ops")
        dry_run = bool(body.get("dry_run", True))
        if not isinstance(ops, list) or not ops:
            raise ValueError("`ops` must be a non-empty list.")
        target = resolve_jailed_path(ws, name)
        if not target.exists():
            raise FileNotFoundError(not_found(ws, name))
        orig = target.read_text(encoding="utf-8", errors="replace")
        updated, printed = apply_sed_ops(orig, ops)
        changed = updated != orig
        diff = "".join(difflib.unified_diff(
            orig.splitlines(keepends=True),
            updated.splitlines(keepends=True),
            fromfile=rel_posix(ws, target),
            tofile=rel_posix(ws, target),
        ))
        if changed and not dry_run:
            target.write_text(updated, encoding="utf-8")
        st = target.stat()
        handler.send_json(200, {
            "name": rel_posix(ws, target),
            "dry_run": dry_run,
            "changed": changed,
            "ops_applied": len(ops),
            "diff": diff[:20000],
            "diff_truncated": len(diff) > 20000,
            "printed": printed[:20000],
            "printed_truncated": len(printed) > 20000,
            "size": st.st_size,
            "updatedAt": int(st.st_mtime * 1000),
        })
        return True

    if path == "/api/files/append":
        body = handler.read_json_body()
        name = body.get("name", "")
        content = body.get("content")
        if not isinstance(content, str):
            raise ValueError("`content` must be a string.")
        target = resolve_jailed_path(ws, name)
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("a", encoding="utf-8") as fh:
            fh.write(content)
        st = target.stat()
        handler.send_json(200, {
            "name": rel_posix(ws, target),
            "appended_chars": len(content),
            "size": st.st_size,
            "updatedAt": int(st.st_mtime * 1000),
        })
        return True

    if path == "/api/files/rename":
        body = handler.read_json_body()
        old_name = body.get("old_name", "")
        new_name = body.get("new_name", "")
        src = resolve_jailed_path(ws, old_name)
        dst = resolve_jailed_path(ws, new_name)
        if not src.exists():
            raise FileNotFoundError(not_found(ws, old_name))
        if dst.exists() and dst != src:
            raise ValueError(f"Target file '{new_name}' already exists.")
        dst.parent.mkdir(parents=True, exist_ok=True)
        src.rename(dst)
        st = dst.stat()
        handler.send_json(200, {
            "name": rel_posix(ws, dst),
            "size": st.st_size,
            "type": guess_mime(dst.name),
            "updatedAt": int(st.st_mtime * 1000),
        })
        return True

    if path == "/api/files/delete":
        body = handler.read_json_body()
        name = body.get("name", "")
        target = resolve_jailed_path(ws, name)
        if not target.exists():
            raise FileNotFoundError(not_found(ws, name))
        target.unlink()
        handler.send_json(200, {"deleted": rel_posix(ws, target)})
        return True

    if path == "/api/files/rmdir":
        body = handler.read_json_body()
        name = body.get("name", "")
        force = bool(body.get("force", False))
        target = resolve_jailed_path(ws, name, allow_dir=True)
        if not target.exists():
            raise FileNotFoundError(not_found(ws, name, "Directory"))
        if not target.is_dir():
            raise ValueError(f"'{name}' is not a directory.")
        rel = rel_posix(ws, target)
        if force:
            shutil.rmtree(target)
        else:
            try:
                target.rmdir()
            except OSError as exc:
                raise ValueError(f"Directory '{name}' is not empty (use force=true to remove it and its contents).") from exc
        handler.send_json(200, {"deleted": rel})
        return True

    if path == "/api/files/backup":
        body = handler.read_json_body()
        name = body.get("name", "")
        label = str(body.get("label", "") or "").strip()
        src = resolve_jailed_path(ws, name)
        if not src.exists():
            raise FileNotFoundError(not_found(ws, name))
        stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
        clean_label = re.sub(r"[^a-zA-Z0-9_-]+", "_", label).strip("_")
        suffix = f"_{clean_label}" if clean_label else ""
        bname = f"backups/{src.stem}_{stamp}{suffix}{src.suffix}"
        dst = resolve_jailed_path(ws, bname)
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        st = dst.stat()
        handler.send_json(200, {
            "name": rel_posix(ws, dst),
            "size": st.st_size,
            "type": guess_mime(dst.name),
            "updatedAt": int(st.st_mtime * 1000),
        })
        return True

    return False
    