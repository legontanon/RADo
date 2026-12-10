# Stage 2 — Task 2.7: Split large file without context bloat

## What was tested
Split a large generated file (122,000 chars / 2,000 lines) into two halves using only
workspace-side operations (`fs.write` + `fs.transform`), verifying the split is lossless
(sizes add up), boundaries are correct, and no file content is returned into chat context
(only compact metadata JSON).

## Exact code (run via execute_js, verbatim except padEnd width)
```js
let s = "";
for (let i = 0; i < N; i++) s += ("L" + String(i).padStart(P,"0")).padEnd(W,"x") + "\n";
await fs.write("test_scratch/s2_t7_big.txt", s);
const lines = s.split("\n"); lines.pop();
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
  returnedChars: 0 });
```
Parameters used: N=2000, P=4, W=60 (template's `padEnd(59)` yields inSize=120000, which
contradicts the pre-written assertion `inSize === 122000`; with W=60 each line is 60
chars + newline = 61, giving exactly 122000 — the single changed input per retry policy).

## Raw result JSON (metadata only)
```json
{"inSize":122000,"aSize":61000,"oSize":61000,"sizesAddUp":true,"aFirst":true,"oFirst":true,"returnedChars":0}
```

## Per-assertion results
| ID | Assertion | Result |
|----|-----------|--------|
| A2.7.1 | inSize === 122000 and aSize + oSize === inSize | PASS (122000; 61000+61000=122000) |
| A2.7.2 | aFirst === true and oFirst === true | PASS |
| A2.7.3 | Returned JSON < 250 chars (110 chars); no file content in chat context | PASS |

## Verdict
**PASS** — split is lossless, boundaries correct, zero content bloat in context.
Retries used: 1 (padEnd width 59 → 60 to satisfy the inSize assertion).
Report written once; task complete.
