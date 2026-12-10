# Stage 3 — Task 3.3: `rado` helper module in run_python_task

Date: 2026-12-10 | Worker: test worker (Stage 3)

## P6 — rado importable; files.list / files.read work as documented — **PASS**

- `import rado` succeeded. `sorted(dir(rado))` contains only:
  `['__class__', '__delattr__', '__dir__', '__doc__' ... standard object dunders..., 'files', 'journal']`
  → module exposes exactly two namespaces: `rado.files`, `rado.journal`.
- `rado.files.list()`:
  - Result type: `list`; element type: `str`; count: **19** entries.
  - First 3 entries (metadata sample only): `'projects'`, `'test_scratch'`, `'test_reports'` (top-level names; subdirectories appear flattened with `/`-style paths per other entries).
- `rado.files.read('test_scratch/s3_t3_fixture.json')` — fixture created via write_user_file with content `"S3-T3-RADO-OK\n"`:
  - Result type: `str`, length **13** chars, exact match `True`.

## P7 — journal.read bounded for llama-server, < 20 printed lines — **PASS**

- Documented signature expectation was a count/lines-style bounded call. Actual signature (via `inspect.signature`):
  `journal.read(unit: str = None, lines: int = 200, since: str = '', priority: str = '', grep: str = '') -> list[str]`
  — matches expectation (bounded by `lines`); no adaptation call was needed.
- Call: `rado.journal.read('llama-server', lines=200→used lines=10, priority='warning')` → returned `list` of length **10** (bounded as requested).
- Printed output for the item: 6 lines total (type/count line + 5 sample lines) < 20. ✓

## Anomalies

1. Minor: the `dir(rado)` listing is dominated by standard `object` dunders; the useful surface is just `files` and `journal`. Cosmetic only.
2. Journal sample for llama-server shows historical failure entries ("Failed with result 'exit-code'", "Start request repeated too quickly") from 2026-12-09 — informational, not a task failure; the service unit itself is currently readable via journal (server running).
3. No signature mismatch encountered; no FAILs, no two-strike triggers.

## Verdicts

| Criterion | Verdict |
|---|---|
| P6 | PASS |
| P7 | PASS |
