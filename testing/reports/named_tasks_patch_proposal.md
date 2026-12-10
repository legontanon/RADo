# Proposal: Named Tasks for `tools/tasks.py`

**Status:** design only — no code executed. For implementation by Claude.
**Scope:** backward-compatible extension. Existing callers of `start_task(ws, code)` keep working unchanged.

---

## 1. Goal

Tasks are currently identified only by auto-generated IDs (`20260101-120000-ab12cd34`).
This makes them hard to find, hard to attribute, and impossible to re-run by intent.
Add an optional human-readable `name` to every task, with lookup and cleanup by name.

## 2. API changes

### 2.1 `start_task(...)` — new optional `name` parameter

```python
def start_task(ws: Path, code: str, timeout_s: int = 30, config: dict | None = None,
               name: str | None = None) -> dict:
```

**Validation rules** (raise `ValueError` on violation, before any directory is created):

| Rule | Rationale |
|------|-----------|
| `name` must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` if provided | filesystem-safe, no spaces/unicode/`..`, bounded length |
| `name` may not be all-digits or look like a timestamp ID | avoids ambiguity with auto IDs |
| Reject if a task with the same name exists **and is still running** | prevents two writers on one name |

**Collision policy for finished tasks:** names are *not* unique across history.
Starting a task with an existing (finished) name is allowed; the name becomes a
"latest run" label. `list_tasks()` returns all runs; `find_task()` returns the newest.

### 2.2 Storage layout

Keep the existing `tasks/<task_id>/` layout. Add the name inside the task dir:

```
tasks/<task_id>/
    script.py
    stdout.txt
    stderr.txt
    result.json        # add: "name": <name or null>
    meta.json          # NEW: {"name": ..., "created_utc": ...}  (optional; name could live only in result.json — see §5)
```

Simplest option (recommended): **store `name` only in `result.json`** and in the
"running" placeholder written by `start_task`. No new file needed, because
`_read_result` already returns the placeholder dict for running tasks.

### 2.3 `list_tasks(ws)` — include name

Each entry gains `"name": str | None`. Sort order unchanged (mtime desc).

### 2.4 New: `find_task(ws, name) -> dict | None`

```python
def find_task(ws: Path, name: str) -> dict | None:
    """Newest task whose name matches; None if no task has that name."""
```

Implementation: iterate `list_tasks(ws)` (already sorted newest-first),
return the first entry whose `name == name`. O(n) is fine — task dirs are few.

### 2.5 New: `delete_task(ws, task_id)` — optional, small win

```python
def delete_task(ws: Path, task_id: str) -> bool:
    """Remove one task directory. Returns True if it existed."""
```

Needed so named tasks can be cleaned up without manual `rm -rf` (the 126-stray-dirs
incident). Reuse the same `_task_dir` id validation.

### 2.6 Unchanged

- `_task_dir`, `_read_result`, `_write_result`, `_execute`, `read_result` signatures.
- `run_python_task` tool wrapper: pass through `name` if the tool layer exposes it.

## 3. Behavior details

1. **`start_task` writes the placeholder with the name:**
   ```python
   _write_result(task_dir, {"id": task_id, "status": "running", "name": name})
   ```
   so `find_task` works even while the task is running.

2. **`_execute` must preserve the name.** The runner currently overwrites
   `result.json` wholesale on completion. Fix: in `_execute`, read the existing
   placeholder (or accept `name` as a parameter) and copy `"name"` into the final
   result dict. Cleanest: pass `name` into `_execute(...)` as a keyword arg with
   default `None`, and include it in the result dict it writes.

3. **Running-name uniqueness check** scans `list_tasks` for `status == "running"`
   with the same name. Cheap; avoids double-start races in the common case.
   (Not a lock — document that it's best-effort.)

4. **Backward compat:** tasks created before this change have no `name` key.
   `list_tasks` should use `entry.get("name")` so old results don't crash readers.

## 4. Test plan (for the implementer)

All tests against a temp workspace; monkeypatch `_execute` (same pattern as
`test_reports/stage4_tasks_test.py`):

1. `start_task(name="demo")` → `result.json` placeholder has `"name": "demo"`, status running.
2. After completion, name survives into final result.
3. `find_task(ws, "demo")` returns newest match; returns `None` for unknown name.
4. Second `start_task(name="demo")` after first finishes → allowed; `find_task` returns the newer one.
5. `start_task(name="demo")` while first still running → `ValueError`.
6. Invalid names (`"a b"`, `"../x"`, `""`, 65 chars, `"-lead"`) → `ValueError`, no dir created.
7. `start_task()` with no name → `"name": None`, everything else unchanged (regression).
8. Old-style `result.json` without `name` key → `list_tasks`/`find_task` don't crash.
9. `delete_task` removes dir, returns False for missing id, rejects invalid ids.

## 5. Open questions for Claude

- **meta.json vs result.json-only:** proposal picks result.json-only (fewer files).
  If the runner ever needs the name before result.json exists, revisit.
- **Name uniqueness toggle:** if you'd rather enforce global uniqueness, add
  `unique_names: bool = False` kwarg instead of changing the default policy.
- **`run_python_task` tool surface:** decide whether the tool schema exposes `name`
  to the model, or keeps it internal.

## 6. Non-goals

- No index/database file — directory scan is sufficient at current scale.
- No name changes/renaming API (delete + re-run covers it).
- No changes to sandboxing, timeouts, or output caps.
