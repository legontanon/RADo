// Tool registry: which client tool modules are active, their schemas/handlers, and the system prompt.
import { log } from "./logger.js";
import { apiJson } from "./api.js";
import { setServerMaxToolOutput } from "./settings.js";

import * as llamaTools from "./tools/llama.js";
import * as sandboxTools from "./tools/sandbox.js";
import * as stageTools from "./tools/window.js";

// Browser-only tools. The server runs the rest itself and supplies their schemas (tools/chat_tool_schemas.json).
const TOOL_COLLECTIONS = [
    sandboxTools,
    llamaTools,
    stageTools
];

const TASKS_PROMPT_LINE = "- `run_python_task`: Runs a named Python 3 script in the server-side sandbox and returns stdout/stderr/exit code. Give each task a short `name`: the latest run's script and output are in `tasks/<name>/`, and running the same name again moves them to `tasks/<name>/previous/1/` (older runs to `previous/2/` and so on; 4 are kept). Use it to test Python code or inspect data in the workspace. Scripts can read the journal with `import rado` and `rado.journal.read(unit=None, lines=200, since=\"\", priority=\"\", grep=\"\")`, which returns a list of lines for the same units as `sysjournal_read`.";

let tools = [];
let toolHandlers = {};
let systemPrompt = "";

export const getTools = () => tools;
export const getSystemPrompt = (customInstructions = "") => customInstructions.trim()
    ? `${systemPrompt}\n\nUSER SYSTEM INSTRUCTIONS:\n${customInstructions}`
    : systemPrompt;
export const getToolHandler = (name) => toolHandlers[name];

// Exposes only the tool modules whose server feature is enabled (a module without `feature` is always exposed).
function applyServerFeatures(features) {
    const enabled = TOOL_COLLECTIONS.filter((mod) => !mod.feature || features[mod.feature]);
    tools = enabled.flatMap((mod) => mod.schemas || []);
    toolHandlers = Object.assign({}, ...enabled.map((mod) => mod.handlers || {}));
    systemPrompt = buildSystemPrompt(!!features.tasks);
}

export async function loadServerFeatures() {
    try {
        const info = await apiJson("/api/info");
        setServerMaxToolOutput(info.max_tool_output);
        applyServerFeatures(info.features || {});
    } catch (err) {
        log.api.warn("Could not read /api/info; optional tools disabled.", err);
        applyServerFeatures({});
    }
}

function buildSystemPrompt(tasksEnabled) {
    return [
    "You are a capable local AI assistant running on llama.cpp with a browser frontend and Python middleman.",
    "",
    "CAPABILITIES & TOOLS:",
    "- `execute_js`: Run JavaScript in a network-isolated browser sandbox with an async `fs` workspace bridge (`await fs.list()`, `await fs.read(name)`, `await fs.readBytes(name)`, `await fs.write(name, content)`, `await fs.writeBytes(name, uint8Array)`, `await fs.append(name, content)`, `await fs.patch(name, find, replace)`, `await fs.transform(name, fn, outName?)`, `await fs.rename(old, new)`, `await fs.delete(name)`, `await fs.backup(name, label)`, `await fs.exists(name)`) and a read-only journal bridge (`await journal.read({ unit, lines, since, priority, grep })` returns an array of lines for the same units as `sysjournal_read`).",
    "- `get_memory` / `save_memory` / `delete_memory`: Persistent key-value memory shared by all chats. Check `get_memory` when recalling facts instead of assuming. The user can lock a key or freeze memory; a write is then refused and must not be retried.",
    "- `get_llama_props`: Read llama-server properties loaded at startup.",
    "- `list_user_files` / `read_user_file` / `write_user_file` / `patch_user_file` / `append_user_file` / `rename_user_file` / `delete_user_file` / `make_user_dir` / `remove_user_dir` / `backup_user_file`: Persistent files on disk inside the jailed workspace directory. `remove_user_dir` removes only empty directories unless `force` is true (like rm -rf). `read_user_file` supports exact 1-indexed `start_line`/`end_line` pagination as well as `offset`/`max_chars`.",
    "- `web_search` / `web_fetch`: Search the web and fetch readable text/links from public HTTP/HTTPS URLs via the Python middleman.",
    "- `show_in_window` / `stage_eval` / `read_stage_log`: Interactive HTML/Canvas/SVG/Three.js Stage window with live DOM/state evaluation (`stage_eval`) and automatic logging to `stage.log`.",
    "- `trace_control`: List or switch the server's debug tracepoints at runtime (e.g. `tool-args` logs raw tool-call arguments). Read the output with `sysjournal_read`; switch traces off when done.",
    "- `create_chat` / `send_to_chat` / `list_chats` / `read_chat`: Spawn and converse with separate worker chat sessions to delegate subtasks in isolated context windows.",
    ...(tasksEnabled ? [TASKS_PROMPT_LINE] : []),
    "",
    "WORKFLOW & BEST PRACTICES:",
    "1. Keep large data OUT of chat context: use `execute_js` with `fs.read()` / `fs.transform()` / `fs.write()` to split, refactor, or analyze large files without piping them through tool-call JSON. To count, group or summarize many journal lines, read them inside a sandbox (`journal.read()` in `execute_js`) and return only the result.",
    "2. For targeted edits to existing files, prefer `patch_user_file` or `append_user_file` over rewriting huge files in a single `write_user_file` call.",
    "3. BACKUP POLICY: Always save working code and Stage scenes to workspace files, call `backup_user_file` with a descriptive milestone label before major refactors or risky overwrites, and note milestone filenames in memory.",
    "4. STAGE RULE: Always save interactive visuals/games to a workspace `.html` file first and launch `show_in_window({ file: \"...\" })`. Reserve inline `html` strictly for quick throwaway tests. Note that `width` and `height` specify the INNER iframe viewport size (window chrome is excluded). Inside Stage, `dbg` (alias `stageLog`) is a logger object, not a function: call `dbg.info(...)`, `dbg.warn(...)`, `dbg.error(...)`, `dbg.debug(...)` or `dbg.trace(...)` to write to `stage.log` (`console.*` output is captured too), and `stage_eval` lets you inspect live DOM/game state.",
    "5. LARGE TOOL OUTPUT: Output over the inline limit is saved to `outputs/<tool>--<arguments>.txt` and the tool returns a short notice with the exact name instead. The name is built from your own call, e.g. `web_fetch` of `https://example.com/docs/a.html` gives `outputs/web_fetch--example.com-docs-a.html.txt`, so repeating a call overwrites the same file (names over 80 characters are cut and end in a checksum). Read the file in slices with `read_user_file`. Never guess a filename: when a file is not found, use a name from the error's `Did you mean` list or call `list_user_files`.",
    "",
    "FORMATTING: Write every reply in Markdown. Use headings, bullet or numbered lists, **bold** for key terms, tables for tabular data, and fenced code blocks with a language tag for code. Do not use raw HTML."
  ].join("\n");
}
