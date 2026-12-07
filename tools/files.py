"""
proxy_tools_files.py — Autonomous jailed workspace filesystem tool collection for middleman.py.
"""

import datetime
import mimetypes
import os
import re
import shutil
import urllib.parse
from pathlib import Path


class JailError(ValueError):
    """Raised when a requested path attempts to escape the workspace jail."""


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


def resolve_jailed_path(workspace: Path, rel_path: str, *, allow_dir: bool = False) -> Path:
    """Resolve a user/LLM-supplied relative path strictly inside `workspace`."""
    if not isinstance(rel_path, str):
        raise JailError("Path must be a string.")
    cleaned = rel_path.strip().replace("\\", "/")
    if not cleaned or "\x00" in cleaned:
        raise JailError("Invalid or empty filename.")
    if cleaned.startswith("/") or re.match(r"^[a-zA-Z]:", cleaned):
        raise JailError("Absolute paths are not allowed.")

    parts = [p for p in cleaned.split("/") if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        raise JailError("Path traversal ('..') is not allowed.")

    root = workspace.resolve()
    candidate = root.joinpath(*parts)
    resolved = candidate.resolve(strict=False)
    try:
        resolved.relative_to(root)
    except ValueError as exc:
        raise JailError(f"Path escapes workspace jail: {rel_path}") from exc

    cur = root
    for part in parts:
        cur = cur / part
        if cur.exists() or cur.is_symlink():
            real_cur = cur.resolve(strict=False)
            try:
                real_cur.relative_to(root)
            except ValueError as exc:
                raise JailError(f"Symlink escapes workspace jail: {rel_path}") from exc

    if not allow_dir and resolved.exists() and resolved.is_dir():
        raise JailError(f"Path is a directory, not a file: {rel_path}")

    return resolved


def rel_posix(workspace: Path, path: Path) -> str:
    return path.resolve().relative_to(workspace.resolve()).as_posix()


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


# =============================================================================
# AUTONOMOUS ROUTE DISPATCH (called by middleman.py)
# =============================================================================
def handle_get(handler, path: str, query_str: str, config: dict) -> bool:
    ws = config["workspace"]
    if path == "/api/files":
        handler.send_json(200, {"files": list_workspace_files(ws)})
        return True

    if path == "/api/files/read":
        qs = urllib.parse.parse_qs(query_str)
        name = (qs.get("name") or [""])[0]
        offset = max(0, int((qs.get("offset") or ["0"])[0] or "0"))
        max_chars = max(100, min(100000, int((qs.get("max_chars") or ["24000"])[0] or "24000")))
        start_line_raw = (qs.get("start_line") or [""])[0]
        end_line_raw = (qs.get("end_line") or [""])[0]

        target = resolve_jailed_path(ws, name)
        if not target.exists():
            handler.send_json(404, {"error": f"File '{name}' not found."})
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
            handler.send_json(404, {"error": f"File '{name}' not found."})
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
            raise FileNotFoundError(f"File '{name}' not found.")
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
            raise FileNotFoundError(f"File '{old_name}' not found.")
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
            raise FileNotFoundError(f"File '{name}' not found.")
        target.unlink()
        handler.send_json(200, {"deleted": rel_posix(ws, target)})
        return True

    if path == "/api/files/backup":
        body = handler.read_json_body()
        name = body.get("name", "")
        label = str(body.get("label", "") or "").strip()
        src = resolve_jailed_path(ws, name)
        if not src.exists():
            raise FileNotFoundError(f"File '{name}' not found.")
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
    