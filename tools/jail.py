"""
jail.py — workspace path jail shared by the server and the task runner subprocess.

Standard library only; keep it free of server-only imports.
"""

import re
from pathlib import Path


class JailError(ValueError):
    """Raised when a requested path attempts to escape the workspace jail."""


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
