# Stage 2 Plan — JS Sandbox fs Bridge (T2) — RE-RUN post-refactor

**Master plan:** `test_plan.md` v2, Stage 2. **Tool under test:** `execute_js`
(browser-sandbox `fs` bridge). **Previous run:** PASS, 15 criteria (P1–P15),
archived at `archive/pre_refactor_run/test_reports/stage*_pre_refactor.md`.
This plan is self-contained and targets CURRENT post-refactor behavior.

## Goal

Verify that `execute_js` can read, transform, split, and write workspace files
entirely inside the sandbox without piping content through chat context, and
re-confirm every known pre-refactor behavior still holds (divergence = FAIL
finding, not a criterion change).

## Prerequisites

- Server running with `execute_js` available; workspace writable.
- No dependency on Stage 1 or other stages.
- Skim of archived reports done (summary + task 2.7); known findings baked in below.

## Execution model

One worker subchat per task group via `create_chat` (master-plan ground rule 3).
Each worker: execute its tasks, write its report ONCE with `write_user_file`,
then STOP. **Report layout choice: one report per task** —
`test_reports/stage2_task2.M.md` for M = 1..7 (matches pre-refactor layout,
eases diffing). Plus a final summary written by the main chat after reading
all reports: `test_reports/stage2_summary.md`.

## Scratch & cleanup inventory (delete nothing outside these)

Scratch files created during tests (all under `test_scratch/`):

- `test_scratch/s2_t1_probe.txt` (2.1)
- `test_scratch/s2_t2_basic.txt` (2.2)
- `test_scratch/s2_t3_basic.txt`, `test_scratch/s2_t3_app.txt` (2.3)
- `test_scratch/s2_t4_fixture.txt`, `test_scratch/s2_t4_out.txt` (2.4)
- `test_scratch/s2_t5_bytes.bin`, `test_scratch/s2_t5_rt.bin` (2.5)
- `test_scratch/s2_t6_src.txt`, `test_scratch/s2_t6_renamed.txt` (2.6)
- `test_scratch/s2_t7_big.txt`, `test_scratch/s2_t7_split_a.txt`, `test_scratch/s2_t7_out.txt` (2.7)

Backups created (under `backups/`):

- one backup matching `backups/s2_t6_src_*_s2t6.txt` (created in 2.6)

Cleanup step (after reports written, with user OK per ground rule 6): list all
`s2_*` files above plus the one backup, delete only those.

## Rules for every task

- All assertions below are written BEFORE execution (anti-waterdown rule).
  They may NOT be relaxed after the fact.
- Max 1 retry per failing call, and only with CHANGED input; then STOP and
  record FAIL. Two-strike rule: never prove a negative — if a search/probe
  comes back empty twice, mark BLOCKED.
- No file content may enter chat context except tiny metadata (sizes,
  checksums, counts, booleans). Workers must `return` compact JSON only.
- Checksums: use an in-sandbox simple deterministic checksum (e.g. sum of
  char codes mod 2^32) — do NOT use crypto APIs (may be unavailable); if a
  checksum primitive is missing, fall back to size + first/last 16 chars.

---

## Task 2.1 — fs.list() shape

**Code:**
```js
await fs.write("test_scratch/s2_t1_probe.txt", "probe");
const all = await fs.list();
const e = all.find(x => x.name === "test_scratch/s2_t1_probe.txt");
return JSON.stringify({
  isArray: Array.isArray(all),
  entryKeys: e ? Object.keys(e).sort() : null,
  nameIsFullPath: !!e,
  size: e ? e.size : null,
  type: e ? e.type : null,
  hasUpdatedAt: e ? ("updatedAt" in e) : null
});
```

**Expected:** array of objects; entry keys include `name,size,type,updatedAt`;
`name` is the full workspace-relative path; size = 5.

**Assertions (pre-written):**
- **A2.1.1** `isArray === true`.
- **A2.1.2** Entry found by FULL-path match (`test_scratch/s2_t1_probe.txt`)
  with `size === 5`, and `Object.keys(entry)` contains all of
  `name,size,type,updatedAt`. (Bare-basename match must NOT be assumed; if
  full-path lookup fails, FAIL — do not retry with basename as a "fix".)

## Task 2.2 — write → read roundtrip + exists

**Code:**
```js
const payload = "line1\nline2\nünïcødé ✓\n"; // exact known string
await fs.write("test_scratch/s2_t2_basic.txt", payload);
const back = await fs.read("test_scratch/s2_t2_basic.txt");
const ex1 = await fs.exists("test_scratch/s2_t2_basic.txt");
const ex2 = await fs.exists("test_scratch/s2_t2_missing_zz.txt");
return JSON.stringify({ exact: back === payload, len: back.length,
  expectedLen: payload.length, ex1: !!ex1, ex2: !!ex2 });
```

**Expected:** byte-exact roundtrip incl. UTF-8 multibyte chars; exists
truthy for present file, falsy for missing.

**Assertions:**
- **A2.2.1** `exact === true` and `len === expectedLen`.
- **A2.2.2** `ex1 === true`, `ex2 === false`.

## Task 2.3 — append (raw concat) + patch (match & non-match)

**Code (append):**
```js
await fs.write("test_scratch/s2_t3_basic.txt", "AAA");
await fs.append("test_scratch/s2_t3_basic.txt", "BBB");
const c = await fs.read("test_scratch/s2_t3_basic.txt");
return JSON.stringify({ content: c, rawConcat: c === "AAABBB",
  hasNewline: c.includes("\n") });
```

**Code (patch match):**
```js
await fs.write("test_scratch/s2_t3_app.txt", "x=1\ny=2\n");
await fs.patch("test_scratch/s2_t3_app.txt", "y=2", "y=42");
const after = await fs.read("test_scratch/s2_t3_app.txt");
return JSON.stringify({ patched: after === "x=1\ny=42\n" });
```

**Code (patch non-match — expect throw):**
```js
const before = await fs.read("test_scratch/s2_t3_app.txt");
let threw = false, msg = "";
try { await fs.patch("test_scratch/s2_t3_app.txt", "ZZZ_NOT_PRESENT", "q"); }
catch (e) { threw = true; msg = String(e && e.message || e); }
const after = await fs.read("test_scratch/s2_t3_app.txt");
return JSON.stringify({ threw, msg: msg.slice(0, 80), untouched: after === before });
```

**Assertions:**
- **A2.3.1** Append is raw concatenation: content === `"AAABBB"`, no
  auto-inserted newline (`hasNewline === false`).
- **A2.3.2** Patch match: exact substring replaced, result === `"x=1\ny=42\n"`.
- **A2.3.3** Patch non-match: `threw === true` AND file content unchanged
  (`untouched === true`). A non-throwing non-match is a FAIL finding.

## Task 2.4 — transform in-place on generated fixture + outName variant

Generate a large-ish fixture inside the sandbox (no context bloat), then
transform twice.

**Code:**
```js
// 5000 lines, each "row-NNNN:" + 4 zero chars => deterministic ~200 KB-ish
let s = "";
for (let i = 0; i < 5000; i++) s += "row-" + String(i).padStart(4,"0") + ":0000\n";
await fs.write("test_scratch/s2_t4_fixture.txt", s);
const inSize = s.length;
// checksum helper
const sum = t => { let h = 0; for (let i = 0; i < t.length; i++) h = (h*31 + t.charCodeAt(i)) >>> 0; return h; };
const before = sum(s);
// outName variant: source must stay intact
await fs.transform("test_scratch/s2_t4_fixture.txt", t => t.split(":0000").join(":"), "test_scratch/s2_t4_out.txt");
const srcAfter = await fs.read("test_scratch/s2_t4_fixture.txt");
const out = await fs.read("test_scratch/s2_t4_out.txt");
// in-place variant on the output copy
await fs.transform("test_scratch/s2_t4_out.txt", t => t.toUpperCase());
const out2 = await fs.read("test_scratch/s2_t4_out.txt");
return JSON.stringify({ inSize, srcUntouched: sum(srcAfter) === before,
  outHasNoZeros: !out.includes("0000"), outLines: out.split("\n").length - 1,
  inplaceUpper: out2 === out.toUpperCase(), outLenChanged: out2.length === out.length });
```

**Expected:** source checksum unchanged after outName transform; output has no
`:0000` sequences; in-place transform uppercases the file with identical length.

**Assertions:**
- **A2.4.1** `srcUntouched === true` (checksum of source identical before/after).
- **A2.4.2** `outHasNoZeros === true` and `outLines === 5000`.
- **A2.4.3** In-place transform applied: `out2 === out.toUpperCase()` and
  lengths equal (no truncation).
- **A2.4.4** Context-bloat check: the entire task returned a single JSON line
  < 300 chars; no fixture content appeared in chat.

## Task 2.5 — binary readBytes/writeBytes roundtrip (and fs.read lossiness note)

**Code:**
```js
const bytes = new Uint8Array([0x00, 0x01, 0x7F, 0x80, 0xC3, 0xA9, 0xFE, 0xFF, 0x00]);
await fs.writeBytes("test_scratch/s2_t5_bytes.bin", bytes);
const back = await fs.readBytes("test_scratch/s2_t5_bytes.bin");
let exact = back.length === bytes.length;
for (let i = 0; exact && i < bytes.length; i++) exact = back[i] === bytes[i];
// demonstrate fs.read lossiness on the same file (metadata only)
const txt = await fs.read("test_scratch/s2_t5_bytes.bin");
return JSON.stringify({ bytesExact: exact, len: back.length,
  readLossy: txt.length !== bytes.length || txt.includes("\uFFFD") ||
             [...txt].some((ch,i) => ch.charCodeAt(0) !== bytes[i]) });
```

**Expected:** `writeBytes`/`readBytes` roundtrip byte-exact incl. NUL/0x80/
0xFE/0xFF; `fs.read` on the same binary is lossy (U+FFFD or byte mismatch).

**Assertions:**
- **A2.5.1** `bytesExact === true`, `len === 9`.
- **A2.5.2** `readLossy === true` (confirms binary must use bytes API; if
  `fs.read` were lossless on binary, that is a behavior divergence → FAIL
  finding per known-issue list).

## Task 2.6 — backup naming, rename, delete

**Code:**
```js
await fs.write("test_scratch/s2_t6_src.txt", "state-v1");
await fs.backup("test_scratch/s2_t6_src.txt", "s2t6");
const b = await fs.list();
const bkp = b.filter(x => x.name.startsWith("backups/s2_t6_src_") && x.name.endsWith("_s2t6.txt"));
await fs.rename("test_scratch/s2_t6_src.txt", "test_scratch/s2_t6_renamed.txt");
const renamedExists = await fs.exists("test_scratch/s2_t6_renamed.txt");
const oldGone = !(await fs.exists("test_scratch/s2_t6_src.txt"));
const renamedContent = await fs.read("test_scratch/s2_t6_renamed.txt");
await fs.delete("test_scratch/s2_t6_renamed.txt");
const deletedGone = !(await fs.exists("test_scratch/s2_t6_renamed.txt"));
return JSON.stringify({ backupCount: bkp.length,
  backupName: bkp.length ? bkp[0].name : null,
  renamedExists, oldGone, contentKept: renamedContent === "state-v1", deletedGone });
```

**Expected:** exactly one new backup matching `backups/s2_t6_src_<timestamp>_s2t6.txt`;
rename preserves content; delete removes the file.

**Assertions:**
- **A2.6.1** `backupCount === 1` and name matches regex
  `^backups/s2_t6_src_[0-9T_-]+_s2t6\.txt$` (pattern: `<basename>_<timestamp>_<label>.txt`).
- **A2.6.2** `renamedExists && oldGone && contentKept === true`.
- **A2.6.3** `deletedGone === true`.

## Task 2.7 — split large file without context bloat (split test)

Master plan Stage 2 explicitly names "split" — the pre-refactor run covered
big-file transform but only lightly; include a split here.

**Code:**
```js
// 2000 lines, 60 chars each + \n = 122,000 bytes, deterministic
let s = "";
for (let i = 0; i < 2000; i++) s += ("L" + String(i).padStart(4,"0")).padEnd(59,"x") + "\n";
await fs.write("test_scratch/s2_t7_big.txt", s);
const lines = s.split("\n"); lines.pop(); // 2000 entries
const half = 1000;
await fs.write("test_scratch/s2_t7_split_a.txt", lines.slice(0, half).join("\n") + "\n");
await fs.transform("test_scratch/s2_t7_big.txt", t => {
  const ls = t.split("\n"); if (ls[ls.length-1] === "") ls.pop();
  return ls.slice(half).join("\n") + "\n";
}, "test_scratch/s2_t7_out.txt");
const a = await fs.read("test_scratch/s2_t7_split_a.txt");
const o = await fs.read("test_scratch/s2_t7_out.txt");
return JSON.stringify({ inSize: s.length, aSize: a.length, oSize: o.length,
  sizesAddUp: a.length + o.length === s.length,
  aFirst: a.startsWith("L0000"), oFirst: o.startsWith("L1000"),
  returnedChars: 0 }); // metadata only by construction
```

**Expected:** split halves reconstruct the original exactly by size; first
lines identify the correct halves; nothing but metadata returned.

**Assertions:**
- **A2.7.1** `inSize === 122000` (deterministic generator) and
  `aSize + oSize === inSize`.
- **A2.7.2** `aFirst === true` and `oFirst === true` (correct split point).
- **A2.7.3** Context-bloat check: returned JSON < 250 chars; no file content
  in chat context.

---

## Task 2.K — Known-issue re-check (post-refactor regression gate)

Covered by tasks above; this table maps each known fact to its assertion.
**Any divergence is a FAIL finding — do not change criteria.**

| # | Known behavior (pre-refactor) | Asserted by |
|---|-------------------------------|-------------|
| K1 | `fs.list()` entries are `{name,size,type,updatedAt}`, full-path names | A2.1.2 |
| K2 | `fs.append` is raw concat, no auto-newline | A2.3.1 |
| K3 | `fs.patch` throws on non-match, file untouched | A2.3.3 |
| K4 | `fs.transform` with `outName` leaves source intact | A2.4.1 |
| K5 | Binary needs `readBytes`/`writeBytes`; `fs.read` lossy UTF-8 | A2.5.1, A2.5.2 |
| K6 | Backup naming `<basename>_<timestamp>_<label>.txt` under `backups/` | A2.6.1 |
| K7 | Sandbox network-isolated; async/await + return supported | every task (all use `await` + `return` successfully) |

## Verdict & Report

- Per-task reports: `test_reports/stage2_task2.1.md` … `stage2_task2.7.md`,
  each written ONCE by its worker subchat (what was tested, exact calls,
  results, per-assertion PASS/FAIL, verdict). No report patching/polishing.
- Main chat then writes `test_reports/stage2_summary.md` consolidating
  verdicts and any K1–K7 divergences, and updates `test_progress.md`.
- Stage verdict: **PASS** only if all assertions A2.1.1–A2.7.3 pass; any
  single failure ⇒ stage verdict FAIL (or PARTIAL if a task was BLOCKED),
  with the failing assertion quoted verbatim from this plan.
- Cleanup: after user OK, delete the listed `test_scratch/s2_*` files and the
  one `backups/s2_t6_src_*_s2t6.txt` backup. Nothing else.

## Retry policy (global)

Max 1 retry per failed call, only with changed input; second failure ⇒ record
FAIL for that assertion and STOP the task. Never prove a negative.
