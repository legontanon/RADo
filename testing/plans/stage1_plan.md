# Stage 1 Plan — File Ops Basics (T1), post-refactor re-run

**Master plan:** `test_plan.md` (v2) · **Plan date:** 2026-12-10
**Status of this stage:** RE-RUN. Stage 1 was executed pre-refactor
(`archive/pre_refactor_run/test_reports/stage1_task*_pre_refactor.md`); the file
tools were refactored afterwards, so all assertions below target CURRENT
behavior. Pre-refactor findings are used only as reference, never as criteria.

## Stage goal

Verify the eight basic file tools work correctly under current implementation:
`read_user_file`, `write_user_file`, `patch_user_file`, `append_user_file`,
`sed_user_file`, `rename_user_file`, `delete_user_file`, `backup_user_file` —
including pagination metadata, exact-match editing, dry-run vs apply semantics,
and safe failure modes.

## Tools under test

| Tool | Aspects covered |
|------|-----------------|
| write_user_file | creation, byte accounting |
| read_user_file | full read, line pagination (start_line/end_line), char pagination (offset/max_chars), metadata (total_lines/total_chars), clamping, out-of-range |
| patch_user_file | exact-match success, non-match error, file untouched on failure |
| append_user_file | append, trailing-newline normalization (current behavior) |
| sed_user_file | dry-run diff (default), apply (dry_run=false), backreference case, line-scoped substitute |
| rename_user_file | success move, conflict-on-existing-target block |
| backup_user_file | snapshot creation under `backups/`, content match |
| delete_user_file | deletion with prior listing |

## Prerequisites

1. Directory `test_scratch/` exists (it does; if not, `make_user_dir("test_scratch")`).
2. No fixture named `test_scratch/s1_*` currently exists except leftover
   `stage6_sceneA.html` / `t6a_probe.txt` (unrelated — leave untouched).
3. Worker executes tasks **in order 1.1 → 1.7**; later tasks depend on state
   left by earlier ones. One subchat may run all tasks, or one subchat per
   task group as the main chat prefers; either is acceptable.
4. Loop discipline: identical failed call twice → mark BLOCKED, stop.

## Cleanup steps (run LAST, after report is written)

1. `list_user_files` and note every file created by this stage (all under
   `test_scratch/`, plus backup files under `backups/` from task 1.6).
2. List them for the user and get confirmation before deleting anything
   (master-plan ground rule 6).
3. On confirmation: `delete_user_file` each `test_scratch/s1_*` fixture.
   Backups under `backups/` may be kept (they are small) — ask the user.
4. Nothing outside `test_scratch/` and `backups/` is touched. No memory keys
   are created, read, or deleted in this stage.

---

## Task 1.1 — Write → read roundtrip + byte accounting

**Calls:**
1. `write_user_file(name="test_scratch/s1_rt.txt", content=)` the exact 10-line
   string below (each line `S1-Lnn` followed by `\n`, including a trailing
   newline after `S1-L10`):
   ```
   S1-L01
   S1-L02
   S1-L03
   S1-L04
   S1-L05
   S1-L06
   S1-L07
   S1-L08
   S1-L09
   S1-L10
   ```
2. `read_user_file(name="test_scratch/s1_rt.txt")` (full read, no pagination).

**Expected result:** write reports success; full read returns the 10 lines
verbatim in order with metadata.

**Pass/fail criteria:**
- **P1**: Full read content equals the written content exactly (lines
  `S1-L01`…`S1-L10`, in order, nothing joined or dropped).
- **P2**: Metadata reports `total_lines=10`.
- **P3**: Metadata reports `total_chars=70` (each line is 6 chars + `\n`;
  10×7 = 70). NOTE: pre-refactor the tool dropped the trailing newline and
  reported 69. Current behavior must be checked, not assumed: if the write
  tool reports a different char count than the read metadata, that
  inconsistency is itself a FAIL.

## Task 1.2 — Pagination metadata (line mode AND char mode)

**Calls:** (on `test_scratch/s1_rt.txt`, unchanged from 1.1)
1. `read_user_file(name="test_scratch/s1_rt.txt", start_line=3, end_line=5)`
2. `read_user_file(name="test_scratch/s1_rt.txt", start_line=9, end_line=999)`
3. `read_user_file(name="test_scratch/s1_rt.txt", start_line=100, end_line=105)`
4. `read_user_file(name="test_scratch/s1_rt.txt", offset=0, max_chars=13)`
5. `read_user_file(name="test_scratch/s1_rt.txt", offset=63, max_chars=20)`

**Expected result & criteria:**
- **P4**: Call 1 returns exactly lines 3–5 (`S1-L03`, `S1-L04`, `S1-L05`) and
  metadata still reports the FULL file's `total_lines=10` / `total_chars=70`.
- **P5**: Call 2 clamps end to EOF: returns lines 9–10, no error.
- **P6**: Call 3 (out of range) returns empty content with valid metadata and
  no error/crash.
- **P7**: Call 4 returns exactly the first 13 chars (`S1-L01\nS1-L02\n` is
  14 chars, so expect `S1-L01\nS1-L` + nothing more — i.e. the literal first
  13 characters of the file) with `total_chars=70` metadata.
- **P8**: Call 5 returns exactly the last 7 chars (`S1-L10\n`) since offset 63
  leaves 7 chars; no error, valid metadata.

## Task 1.3 — Patch: exact-match success + non-match error

**Calls:** (on `test_scratch/s1_rt.txt`)
1. `patch_user_file(name="test_scratch/s1_rt.txt", find="S1-L07", replace="S1-L07-EDITED")`
2. `read_user_file(name="test_scratch/s1_rt.txt", start_line=7, end_line=7)`
3. `patch_user_file(name="test_scratch/s1_rt.txt", find="NO-SUCH-TEXT-XYZ", replace="x")`
4. `read_user_file(name="test_scratch/s1_rt.txt")` (full read)

**Expected result & criteria:**
- **P9**: Call 1 succeeds (single occurrence). Call 2 returns line 7 ==
  `S1-L07-EDITED`; all other lines unchanged on the full read of call 4.
- **P10**: After call 4, `total_chars=76` (70 + 6 for `-EDITED`) and
  `total_lines=10`.
- **P11**: Call 3 FAILS with a clear error mentioning the file and the missing
  target text (pre-refactor wording: `Patch target not found ...`); it does
  not crash and does not modify the file.
- **P12**: After the failed patch (call 3), re-read line 7
  (`read_user_file(start_line=7, end_line=9)`): it must still be
  `S1-L07-EDITED`, `total_lines=10`, `total_chars=76` — file untouched by the
  failed patch. (Order the calls as: 1 patch-OK, 2 read line 7, 3
  patch-fail, 4 read line 7 + metadata.)

## Task 1.4 — Append behavior incl. trailing-newline normalization

**Background:** current `append_user_file` normalizes trailing newlines
(memory note). The fixture after 1.3 ends with `S1-L10\n` (trailing newline
present). This task tests both: append onto a file that already ends in `\n`,
and append of content whose trailing newline must be normalized.

**Calls:** (on `test_scratch/s1_rt2.txt` — a fresh fixture to isolate from 1.3)
1. `write_user_file(name="test_scratch/s1_rt2.txt", content="ALPHA\nBETA")`
   (note: NO trailing newline after BETA).
2. `append_user_file(name="test_scratch/s1_rt2.txt", content="\nGAMMA\n")`
3. `read_user_file(name="test_scratch/s1_rt2.txt")`
4. `append_user_file(name="test_scratch/s1_rt2.txt", content="DELTA\n")`
5. `read_user_file(name="test_scratch/s1_rt2.txt")`

**Expected result & criteria:**
- **P13**: After call 3, the file contains lines `ALPHA`, `BETA`, `GAMMA` —
  i.e. append of `"\nGAMMA\n"` did NOT produce a blank line between BETA and
  GAMMA if the tool normalizes, OR it did — record what actually happens, but
  the assertion is: **no corrupted/joined lines** (e.g. never `BETAGAMMA`).
  Whichever normalization rule the current tool implements, the result must be
  well-formed lines. Concretely: full read must show `ALPHA` and `BETA` on
  separate lines, and `GAMMA` on its own line.
- **P14**: After call 5, metadata reports `total_lines=4` with lines
  `ALPHA`, `BETA`, (possibly blank), `GAMMA`, `DELTA` in that order — the
  appended `DELTA\n` must land on its own line regardless of whether the file
  ended with a newline (this is the normalization guarantee). If a blank line
  exists it must be empty, never a merge.
- **P15**: The tool's reported "appended N chars / now M chars" figures are
  internally consistent with the final `total_chars` from call 5.

## Task 1.5 — Sed: dry-run vs apply, backreference, line scoping

**Calls:** (on a fresh fixture)
1. `write_user_file(name="test_scratch/s1_sed.txt", content=)` :
   ```
   item-1 apple
   item-2 banana
   item-3 cherry
   item-4 apple
   ```
2. `sed_user_file(name="test_scratch/s1_sed.txt", ops=[{op:"substitute", pattern:"item-(\\d) (.+)", replacement:"\\2-\\1"}], dry_run=true)`
   (dry_run defaults to true; pass it explicitly for clarity).
3. `sed_user_file(name="test_scratch/s1_sed.txt", ops=[{op:"substitute", pattern:"item-(\\d) (.+)", replacement:"\\2-\\1", global:false, start_line:2, end_line:3}], dry_run=true)`
4. `sed_user_file(name="test_scratch/s1_sed.txt", ops=[{op:"substitute", pattern:"item-(\\d) (.+)", replacement:"\\2-\\1"}], dry_run=false)`
5. `read_user_file(name="test_scratch/s1_sed.txt")`

**Expected result & criteria:**
- **P16**: Call 2 returns a unified diff. Insert one verification read after
  call 3 (`read_user_file(name="test_scratch/s1_sed.txt")`): the file must
  still contain the ORIGINAL `item-N fruit` lines — dry-run did not change
  anything. (Authoritative; do not infer from later state.)
- **P17**: Call 3's dry-run diff touches only lines 2–3 (context may show
  more, but `-`/`+` hunks must be confined to the banana/cherry lines).
- **P18**: After call 4 (apply) + call 5: all four lines are transformed with
  backreferences EXPANDED correctly — `apple-1`, `banana-2`, `cherry-3`,
  `apple-4`. Known quirk: the dry-run diff may render backreferences
  literally (e.g. show `\2-\1` in the diff text); that is a display issue,
  NOT a failure, as long as apply expands correctly. Record whether the quirk
  still exists.
- **P19**: `total_lines=4` after apply; no lines joined or duplicated.

## Task 1.6 — Rename (incl. conflict) + backup

**Calls:**
1. `backup_user_file(name="test_scratch/s1_sed.txt", label="s1_pre_rename")`
2. `list_user_files` — locate the new backup file under `backups/`.
3. `read_user_file(name=<backup path>)`
4. `rename_user_file(old_name="test_scratch/s1_rt2.txt", new_name="test_scratch/s1_rt2_moved.txt")`
5. `list_user_files` (confirm old name gone, new name present)
6. `rename_user_file(old_name="test_scratch/s1_sed.txt", new_name="test_scratch/s1_rt2_moved.txt")`
   (target EXISTS → must be blocked)

**Expected result & criteria:**
- **P20**: Call 1 succeeds; a file matching `backups/s1_sed.txt_<timestamp>_s1_pre_rename.*`
  (or similar `<basename>_<timestamp>_<label>` pattern) exists in `backups/`.
- **P21**: Call 3's content equals the pre-rename content of
  `test_scratch/s1_sed.txt` byte-for-byte (same lines, same order).
- **P22**: Call 4 succeeds; afterwards `test_scratch/s1_rt2.txt` no longer
  exists and `test_scratch/s1_rt2_moved.txt` does (per `list_user_files`).
- **P23**: Call 6 is REFUSED with an error about the existing target (current
  behavior: rename blocks on existing target). No file is moved or
  overwritten; both `s1_sed.txt` and `s1_rt2_moved.txt` still exist afterwards.

## Task 1.7 — Delete with cleanup listing

**Calls:**
1. `list_user_files` (enumerate all `test_scratch/s1_*` files)
2. Present the list to the user for confirmation (ground rule 6). On OK:
3. `delete_user_file(name="test_scratch/s1_sed.txt")` — wait, it was NOT
   renamed in 1.6 (rename was blocked), so delete it here.
4. `delete_user_file(name="test_scratch/s1_rt.txt")`
5. `delete_user_file(name="test_scratch/s1_rt2_moved.txt")`
6. `list_user_files` — confirm none of the three appear.

**Expected result & criteria:**
- **P24**: Each delete call succeeds.
- **P25**: Final listing contains no `test_scratch/s1_*` files.
- **P26**: No file outside `test_scratch/` was deleted (backups under
  `backups/` are retained unless the user explicitly says otherwise).

---

## Fixture inventory

| Fixture | Created in | Used in | Final state |
|---------|-----------|---------|-------------|
| test_scratch/s1_rt.txt | 1.1 | 1.1–1.3 | patched (S1-L07-EDITED) |
| test_scratch/s1_rt2.txt → s1_rt2_moved.txt | 1.4 | 1.4, 1.6 | renamed |
| test_scratch/s1_sed.txt | 1.5 | 1.5–1.7 | sed-applied, backed up |

## Verdict & Report

- **Report file:** a SINGLE file, `test_reports/stage1_task1.md` (this stage
  runs as one task group; no per-task report files).
- Report must contain: per-criterion verdict table (P1–P26, PASS/FAIL/BLOCKED
  with one-line evidence each), exact tool calls made, any anomalies (e.g.
  whether the sed dry-run backreference-literal quirk persists, whether
  trailing-newline normalization matches the memory note), leftover state
  (backup files under `backups/`), and an overall stage verdict.
- Verdict rule: stage PASS only if all of P1–P26 pass. Any FAIL → stage FAIL
  (or PARTIAL if the main chat decides to split); criteria may NOT be relaxed
  post-hoc (anti-waterdown rule, master plan ground rule 8).
- Two-strike rule applies to every call: one repeat of an identical failed
  call → mark that criterion BLOCKED and move on.
