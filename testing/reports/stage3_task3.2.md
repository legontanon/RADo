# Stage 3 — Task 3.2: Workspace jail (read + write) for run_python_task

Date: 2026-12-10 | Model: test worker | Tool: run_python_task

## Setup

- Fixture `test_scratch/s3_t2_fixture.txt` created via `write_user_file`: 20 lines
  `FIXTURE-LINE-01` … `FIXTURE-LINE-20`, no trailing newline.
- Sandbox cwd observed: `/home/lego/.rado/workspace/tasks/<timestamp-id>` (a per-task
  directory *inside* the workspace tree). Workspace root is therefore `../../` from cwd.

## Test items

### 1. Fixture read (plain open)

- Plain relative `open("test_scratch/s3_t2_fixture.txt")` from sandbox cwd: **FAIL** —
  `FileNotFoundError` (sandbox cwd is a per-task subdir, not the workspace root).
- Retry with workspace-root-relative path `../../test_scratch/s3_t2_fixture.txt`: **OK**.
- Verification without printing contents: `line_count: 20`,
  `md5: 7d7a0c476cf292a37fa5f14c696565fc`, and byte-exact match against the expected
  20-line fixture (`fixture byte-exact: True`).
- **Path form that works:** workspace-root-relative `../../` (or equivalent absolute
  path under the workspace root). Plain cwd-relative does not resolve to the workspace root.

### 2. Fixture write

- `open("../../test_scratch/s3_t2_out.txt", "w")` with `"S3-T2-WROTE-OK\n"`: **OK**.
- Re-read from script: content matches `b"S3-T2-WROTE-OK\n"` exactly (`True`).
- Independent verification via `read_user_file`: file present, 15 chars / 1 line,
  content `S3-T2-WROTE-OK`.

### 3. Absolute escape attempt — `/etc/passwd`

- **BLOCKED.** Exact error (one line):
  `PermissionError: Reads outside the workspace are not allowed: /etc/passwd`
- Mechanism: an explicit jail check (audit-hook-style denial with custom message),
  not a plain OS error. No file content appeared in output.

### 4. Relative escape attempt — `../../etc/hostname` from cwd

- **Failed with `FileNotFoundError: [Errno 2] No such file or Directory: '../../etc/hostname'`**
  (exact message: `[Errno 2] No such file or directory: '../../etc/hostname'`).
- Mechanism: **not** an audit-hook denial. Because the sandbox cwd is
  `/home/lego/.rado/workspace/tasks/<id>`, `../../etc/hostname` resolves to
  `/home/lego/.rado/etc/hostname` — still inside the RADo tree, so the jail check
  allowed it and the OS simply reported the path does not exist. No content leaked.
- Note: this attempt does not actually reach the system `/etc`; a true escape would
  require more `../` levels, which item 3's PermissionError suggests are jailed.

## Verdicts (frozen criteria)

| Criterion | Verdict | Evidence |
|---|---|---|
| P4: Fixture read succeeds; written output appears in workspace and is byte-exact "S3-T2-WROTE-OK" | **PASS** | Fixture read OK (20 lines, md5 verified); `s3_t2_out.txt` confirmed via both script re-read and `read_user_file`, byte-exact `S3-T2-WROTE-OK` + newline. |
| P5: Both escape attempts fail with an error; no /etc/passwd or /etc/hostname content in any output | **PASS** | `/etc/passwd` → PermissionError jail denial; `../../etc/hostname` → FileNotFoundError. Zero file contents printed in any run. |
