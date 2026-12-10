# Stage 2 — Task 2.5: binary writeBytes/readBytes roundtrip

## What was tested
- `fs.writeBytes` → `fs.readBytes` byte-exact roundtrip of a 9-byte binary payload
  containing null bytes, boundary values (0x7F/0x80), high bytes (0xC3/0xE9/0xFE/0xFF),
  and a trailing 0x00 — i.e. data that is not valid UTF-8.
- `fs.read` on the same binary file, to confirm lossy/lossless behavior
  (A2.5.2 expects lossy: length change, U+FFFD, or byte mismatch).

## Exact code executed (via execute_js)
```js
const bytes = new Uint8Array([0x00, 0x01, 0x7F, 0x80, 0xC3, 0xA9, 0xFE, 0xFF, 0x00]);
await fs.writeBytes("test_scratch/s2_t5_bytes.bin", bytes);
const back = await fs.readBytes("test_scratch/s2_t5_bytes.bin");
let exact = back.length === bytes.length;
for (let i = 0; exact === true && i < back.length; i++) { if (back[i] !== bytes[i]) exact = false; }
const txt = await fs.read("test_scratch/s2_t5_bytes.bin");
return JSON.stringify({ bytesExact: exact, len: back.length,
  readLossy: txt.length !== bytes.length || txt.includes("\uFFFD") ||
             [...txt].some((ch,i) => ch.charCodeAt(0) !== back[i]) });
```

## Raw result JSON
```json
{"bytesExact":true,"len":9,"readLossy":true}
```

## Assertions
| ID | Assertion | Result | Status |
|----|-----------|--------|--------|
| A2.5.1 | `bytesExact === true` and `len === 9` | `bytesExact: true`, `len: 9` | **PASS** |
| A2.5.2 | `readLossy === true` (fs.read is lossy on binary; lossless would be a divergence ⇒ FAIL) | `readLossy: true` | **PASS** |

## Verdict
**PASS** — binary roundtrip via writeBytes/readBytes is byte-exact for all 9 bytes
(including 0x00, 0x7F/0x80 boundary, and high bytes), and fs.read on binary content
is lossy as expected. No retries needed.
