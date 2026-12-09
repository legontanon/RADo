// Keeps large tool output out of the chat context: over the limit it is saved under outputs/ and only a summary is returned.
import { getMaxToolOutput } from "./settings.js";
import { writeTextFileToDB } from "./files_db.js";
import { emit } from "./events.js";

export async function capToolOutput(text, label) {
    const limit = getMaxToolOutput();
    if (text.length <= limit) return text;
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
    const name = `outputs/${label}_${stamp}_${Math.random().toString(36).slice(2, 6)}.txt`;
    const lines = text.split("\n").length;
    try {
        const rec = await writeTextFileToDB(name, text, "text/plain");
        await emit("files:changed");
        return `Output exceeded the inline limit (${limit} chars) and was saved to "${rec.name}" (${rec.size} bytes, ${text.length} chars, ${lines} lines). Read it in slices with read_user_file (start_line/end_line) only if needed.`;
    } catch (err) {
        return `${text.slice(0, limit)}\n... [truncated ${text.length - limit} chars; saving to outputs/ failed: ${err.message}]`;
    }
}
