# Stage 1 Test Report — Core Tool Surface

- **Date:** 2026-12-10
- **Plan:** `test_plans/stage1_plan.md` (executed per P3 amendments in chat)
- **Executor:** main chat (agent chose direct execution over delegated worker)
- **Scratch dir:** `test_scratch/` (left intact pending user confirmation)

## Verdict summary

| Task | Area | Result | Notes |
|------|------|--------|-------|
| 1.1 | write→read roundtrip | **PASS** (with anomaly) | Byte counts consistent; trailing newline stripped |
| 1.2 | pagination | **PASS** (with anomaly) | Line mode + clamping correct; small `max_chars` ignored |
| 1.3 | UTF-8 / binary | **PASS** (with anomaly) | Multibyte roundtrip clean; byte counts count *characters*, not bytes |
| 1.4 | patch semantics | **PASS** (with anomaly) | Unique/ambiguous/replace_all/multi-line all correct; replacement may insert literal `\n` |
| 1.5 | sed ops | **PASS** (with anomaly) | substitute/delete/insert/print correct; `after_line` beyond EOF silently dropped |
| 1.6 | error paths | **PASS** | Clean errors for missing files; rename works |

Overall: **no hard failures**. All anomalies are minor/documentation-level except possibly the `\n`-in-patch-replacement issue, which should be re-checked.

---

## 1.1 Write → read roundtrip

Files: `test_scratch/s1_rt.txt` (10 lines, `S1-L01`..`S1-L10`).

- Write reported **69 B**; full read metadata: **10 lines / 69 chars** → write and read are **consistent**.
- **Anomaly:** content was written with a trailing newline (70 bytes on disk per raw check), but the tool reported 69 and the trailing newline is not reflected in metadata. Newline appears to be stripped or not counted.

## 1.2 Pagination

On `s1_rt.txt` (10 lines / 69 chars):

| Call | Result | Verdict |
|------|--------|---------|
| `start_line=3, end_line=5` | lines 3–5 exact | PASS |
| `start_line=9, end_line=999` | clamped to line 10; header "lines 9-10" | PASS |
| `start_line=100, end_line=105` | empty content; header says "lines 100-10" | PASS w/ cosmetic bug (header shows end < start) |
| `offset=63, max_chars=20` | returned last 6 chars correctly | PASS |
| `offset=0, max_chars=13` | **returned entire 69-char file** | ANOMALY |
| `offset=0, max_chars=5` | returned entire file again | ANOMALY (confirms) |
| `offset=5, max_chars=10` | correct slice | PASS |
| line-mode + `max_chars=7` together | line mode won; `max_chars` ignored | PASS (precedence documented in tool desc) |

**Anomaly A1:** small `max_chars` (5, 13) appears to be ignored / below some floor, returning the whole file. Larger values behave correctly. Suspect a minimum-chars floor or a "small slice → return all" shortcut. Worth a code look.

## 1.3 UTF-8 / binary

File: `test_scratch/s1_bin.txt`, content `line1: café — naïve 日本語\n`.

- Write reported **33 B**; read roundtripped all multibyte characters correctly (café, em-dash, naïve, 日本語).
- Raw disk check: file is **37 bytes** on disk. Tool reported 33 → the reported "B" counts **Unicode characters**, not UTF-8 bytes.
- **Anomaly A2:** byte-count reporting is character-count for non-ASCII files (33 chars vs 37 bytes). Cosmetic but misleading in a field named bytes.

## 1.4 Patch semantics

Files: `s1_patch.txt`, `s1_ambig.txt`.

| Test | Result | Verdict |
|------|--------|---------|
| Unique find/replace (`BBB`→`XXX`) | applied, verified by read | PASS |
| Find-not-present (`ZZZ`) | clean error "not found in file" | PASS |
| Ambiguous find (`X`, 3 occurrences) | clean error listing 3 matches + hint | PASS |
| `replace_all=true` on ambiguous | all 3 replaced, verified | PASS |
| Multi-line find `DDD\nEEE` (DDD not adjacent to EEE) | clean error "not found" | PASS |
| Multi-line *replacement* `XXX`→`ZZZ\nFFF` | **literal `\n` inserted** — file now contains `ZZZ\nFFF` as one line of backslash-n chars | ANOMALY A3 |

Raw check of `s1_patch.txt`: `AAA\nZZZ\nFFF\nCCC\nDDD` where the middle shows a **literal backslash-n** (`b'AAA\\nZZZ\\nFFF\\nCCC\\nDDD'` region) rather than two real lines. The replacement text's `\n` escape was not interpreted.

**Anomaly A3 (most significant):** newlines in `patch_user_file` replacement strings are inserted literally as `\n` characters instead of becoming real line breaks. Recommend either interpreting escapes or documenting that multi-line replacements are unsupported.

## 1.5 sed_user_file

File: `s1_sed.txt` (6 lines).

| Test | Result | Verdict |
|------|--------|---------|
| dry_run=true (substitute + delete + insert) | diff returned, file unchanged | PASS |
| Same ops with dry_run=false | applied; read verified: BETA replaced, epsilon line deleted, `inserted-line-X` after line 3 | PASS |
| `insert after_line=99` (beyond EOF) | **silently dropped** — no ghost line, no error | ANOMALY A4 (safe but silent) |
| `print` op with range | returned numbered lines, file unchanged | PASS |
| substitute `gamma`→`GAMMA` | applied (case-sensitive default confirmed by earlier failed lowercase match on `GAMMA`) | PASS |
| Mixed ops (substitute + beyond-EOF insert) in one call | substitute applied, insert dropped | PASS w/ A4 |

## 1.6 Error paths

| Test | Result | Verdict |
|------|--------|---------|
| rename existing (`s1_nl.txt` → `s1_nl_renamed.txt`) | success | PASS |
| rename missing file | clean error "File ... not found" | PASS |
| read missing file | clean error "File ... not found" | PASS |

---

## Anomaly register (for triage)

| ID | Tool | Severity | Description |
|----|------|----------|-------------|
| A1 | read_user_file | minor | `max_chars` values 5–13 ignored; whole file returned. Larger values fine. |
| A2 | write_user_file | cosmetic | Reported "B" is character count, not UTF-8 byte count (33 vs 37). |
| A3 | patch_user_file | **medium** | `\n` in replacement inserted literally, not as a newline. |
| A4 | sed_user_file | cosmetic | `insert after_line` beyond EOF silently dropped (no error/warning). |
| A5 | read_user_file | cosmetic | Out-of-range `start_line` header renders "lines 100-10". |
| A6 | write_user_file | cosmetic | Trailing newline stripped / not counted in metadata. |

## Files left in `test_scratch/` (awaiting confirmation to delete)

`s1_rt.txt`, `s1_bin.txt`, `s1_nl_renamed.txt` (renamed from `s1_nl.txt`), `s1_patch.txt`, `s1_sed.txt`, `s1_ambig.txt`