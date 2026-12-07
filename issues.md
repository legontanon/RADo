# RADo / bridge issue tracker (local)

Findings from agent sessions, kept here so they don't evaporate at compaction.
Promote to GitHub issues (legontanon/RADo) when convenient — auth required there.

Format: status / severity / description / repro / suggested fix

---

## 1. sysjournal_read: zero-match returns raw journalctl error
- **Status:** OPEN (partially addressed by d628b5b)
- **Severity:** low (UX/contract, not correctness)
- **Description:** When a grep pattern matches nothing, journalctl exits 1 and the tool surfaces "journalctl exited with 1" as if it were a failure. Users can't distinguish "no matches" from "tool broken".
- **Repro:** `sysjournal_read(unit=llama-server, grep="CUDA", since="7 days ago")` on a journal with no CUDA lines → error instead of empty result.
- **Suggested fix:** Treat journalctl exit 1 with no output as empty: return `total_matches: 0` + empty sample. (With Python-side filtering post-d628b5b, this may just be a matter of not propagating the exit code when stdout is empty.)
- **Found:** 2026-12-07, testing session.

## 2. RADo startup banner not visible at notice level+
- **Status:** OPEN
- **Severity:** low (observability)
- **Description:** The startup banner listing enabled modules ("Modules: tools.files, tools.web, ...") could not be found via `priority: notice` filtering or grep for "RADo" over 10 days of journal. Either it logs below notice, or to a unit other than llama-server.
- **Why it matters:** The banner is the canonical "what's enabled right now" answer; agents and users should be able to find it programmatically.
- **Suggested fix:** Log the banner at notice level, or ensure it's reachable in the llama-server unit journal.
- **Found:** 2026-12-07, testing session.

## 3. tools.tasks not registered in session tool lists
- **Status:** OPEN — likely moot once toolbox lands
- **Severity:** medium (feature gap)
- **Description:** Server ran with `--with-tasks`, RADo banner confirmed module enabled, but the task tools never appeared in the agent's tool registry. Registry resolution / session pinning is a separate layer from the server flag.
- **Note:** The toolbox addition is the intended resolution. If task tools still don't appear after it lands, reopen this as the bug.
- **Found:** 2026-12-07 (prior chat + this session).

---

## Resolved

- **sysjournal_read grep broken (PCRE2 / -g path):** FIXED in d628b5b (local main, unpushed). journalctl no longer gets `-g`; Python `re` filters instead. Verified live: `grep: "slot"` → 3,529 matches, `grep: "task"` → 3,543 matches. Caveat: default is now case-sensitive (no PCRE2 smart-case); `ignore_case` / `(?i)` handled by Python re. Residual rough edge tracked as #1 above.