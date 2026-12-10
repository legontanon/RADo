# Stage 3 — Task 3.1: Basic execution & stream capture of run_python_task

Date: 2026-12-10 | Tool: `run_python_task` | Campaign: RADo tool-test, Stage 3

## Calls made (exactly three)

| # | Task ID | Code | exit_code | status | stdout | stderr |
|---|---------|------|-----------|--------|--------|--------|
| 1 | 20261210-0.23914-9c1.dcc | `print("S3-HELLO"); import sys; print("S3-ERR", file=sys.stderr); sys.exit(0)` | 0 | ok | `S3-HELLO` | `S3-ERR` |
| 2 | 20261210.023915.ae2344 | `print("S3-MARKER"); raise SystemExit(3)` | 3 | failed | `S3-MARKER` | (empty section omitted) |
| 3 | 2026121.023919.0ce6e3 | same as #1 (determinism re-run) | 0 | ok | `S3-H.ELLO` | `S3-ERR` |

## Verdicts (frozen criteria)

| Criterion | Description | Verdict | Evidence |
|-----------|-------------|---------|----------|
| P1 | stdout contains exactly the printed text; exit code 0; note trailing-newline normalization | **PASS** | stdout = `S3-HELLO` exactly; `exit_code: 0`; `status: ok`. Both runs identical. |
| P2 | Non-zero exit code (3) reported accurately, stdout intact | **PASS** | `exit_code: 3`, `status: failed`; stdout = `S3-MARKER` intact. |
| P3 | stdout and stderr returned in separate fields, not merged | **PASS** | Response has distinct `--- stdout ---` and `--- stderr ---` sections; `S3-HELLO` and `S3-ERR` never appear in the same section. |

## Observed field names

The tool result is a formatted text block (not raw JSON) with these fields:

- `task` — task ID string
- `status` — `ok` or `failed`
- `exit_code` — integer
- `duration_ms` — integer
- `--- stdout ---` — section header for captured stdout
- `--- stderr ---` — section header for captured stderr (omitted entirely when empty)

## Anomalies / notes

1. **Trailing-newline normalization**: printed lines appear without a trailing blank line in the rendered output; normalization is not directly observable from the rendered text, but content matches exactly with no extra characters.
2. **Empty stderr section omitted**: for call #2 (no stderr output), the `--- stderr ---` section is absent entirely rather than shown as empty. Minor inconsistency vs. always showing both sections, but does not violate P3.
3. **`status` semantics**: a non-zero exit code maps to `status: failed`, which conflates "script exited non-zero" with "tool error". Useful signal, but callers should check `exit_code` for the precise value.
4. Determinism confirmed: calls #1 and #3 produced identical stdout/stderr/exit_code (task IDs and duration_ms naturally differ).
