# Stage 2 — Task 2.1: fs.list() shape

## What was tested
The shape of the value returned by `fs.list()` in the execute_js sandbox:
- Whether it is a plain Array.
- Whether entries can be found by FULL workspace-relative path match (no basename retry).
- The set of keys on an entry, and the `size`, `type`, `updatedAt` fields for a known file.

## Exact code run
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

Retries used: 0 (first call succeeded).

## Raw result JSON
```json
{"isArray":true,"entryKeys":["name","size","type","updatedAt"],"nameIsFullPath":true,"size":5,"type":"text/plain","hasUpdatedAt":true}
```

## Per-assertion results
| ID | Assertion | Result | Evidence |
|----|-----------|--------|----------|
| A2.1.1 | `isArray === true` | PASS | raw result: `"isArray":true` |
| A2.1.2 | Entry found by FULL-path match; `size === 5`; entry keys include all of `name,size,type,updatedAt` | PASS | Full-path find succeeded (`"nameIsFullPath":true`), `"size":5`, `"entryKeys":["name","size","type","updatedAt"]` contains all required keys; `hasUpdatedAt:true` |

## Verdict
**PASS**
