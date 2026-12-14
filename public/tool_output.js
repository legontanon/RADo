// Keeps large tool output out of the chat context: over the limit it is saved under outputs/ and only a summary is returned.
import { getMaxToolOutput } from "./settings.js";
import { writeTextFileToDB } from "./files_db.js";
import { emit } from "./events.js";

function crc32Hex(text) {
    let crc = -1;
    for (const byte of new TextEncoder().encode(text)) {
        crc ^= byte;
        for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1));
    }
    return ((crc ^ -1) >>> 0).toString(16).padStart(8, "0");
}

// `code` is the source the tool ran: the same code always saves to the same file, as spill_name does on the server.
export async function capToolOutput(text, tool, code) {
    const limit = getMaxToolOutput();
    if (text.length <= limit) return text;
    const name = `outputs/${tool}--${crc32Hex(String(code ?? ""))}.txt`;
    const lines = text.split("\n").length;
    try {
        const rec = await writeTextFileToDB(name, text, "text/plain");
        await emit("files:changed");
        return `Output exceeded the inline limit (${limit} chars) and was saved to "${rec.name}" (${rec.size} bytes, ${text.length} chars, ${lines} lines). Read it in slices with read_user_file (start_line/end_line) only if needed.`;
    } catch (err) {
        return `${text.slice(0, limit)}\n... [truncated ${text.length - limit} chars; saving to outputs/ failed: ${err.message}]`;
    }
}
