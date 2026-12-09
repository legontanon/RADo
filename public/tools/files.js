// Autonomous client tool collection: jailed workspace file operations via middleman.py.
import { formatBytes } from "../util.js";
import { getAllFiles, readFileSliceFromDB, writeTextFileToDB, patchFileInDB, sedFileInDB, appendFileInDB, renameFileInDB, deleteFileFromDB, backupFileInDB } from "../files_db.js";
import { emit } from "../events.js";

export const schemas = [
    {
        type: "function",
        function: {
            name: "list_user_files",
            description: "Lists all files stored in the jailed workspace directory.",
            parameters: { type: "object", properties: {} }
        }
    },
    {
        type: "function",
        function: {
            name: "read_user_file",
            description: "Reads text content from a workspace file. Supports either 1-indexed line pagination (`start_line`/`end_line`) or character slicing (`offset`/`max_chars`), and returns exact total_lines/total_chars metadata.",
            parameters: {
                type: "object",
                properties: {
                    name: { type: "string", description: "Exact workspace-relative filename." },
                    start_line: { type: "integer", description: "Optional 1-indexed start line (inclusive)." },
                    end_line: { type: "integer", description: "Optional 1-indexed end line (inclusive)." },
                    offset: { type: "integer", description: "Character offset when not using line pagination (default 0)." },
                    max_chars: { type: "integer", description: "Maximum characters to return (default 24000)." }
                },
                required: ["name"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "write_user_file",
            description: "Creates or overwrites a text file in the jailed workspace.",
            parameters: {
                type: "object",
                properties: {
                    name: { type: "string", description: "Workspace-relative path (subfolders allowed, e.g. src/app.js)." },
                    content: { type: "string" },
                    type: { type: "string", description: "Optional MIME type." }
                },
                required: ["name", "content"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "patch_user_file",
            description: "Performs a targeted search-and-replace inside an existing workspace file without rewriting the whole file.",
            parameters: {
                type: "object",
                properties: {
                    name: { type: "string" },
                    find: { type: "string", description: "Exact substring to match." },
                    replace: { type: "string", description: "Replacement text." },
                    replace_all: { type: "boolean", description: "Replace all occurrences (default false; errors if ambiguous)." }
                },
                required: ["name", "find", "replace"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "sed_user_file",
            description: "Sed-style editor for a workspace file. Applies ops in order; line numbers are 1-based and refer to the file as already edited by earlier ops. An end_line beyond the file is clamped to its last line if the range starts within the file. Defaults to dry_run=true, which returns a unified diff without writing. Call again with dry_run=false to apply. Ops: print (start_line/end_line optional, default whole file; returns the lines numbered, does not change the file), substitute (regex pattern, Python re replacement syntax such as \\1, optional global, ignore_case, start_line/end_line), delete (start_line, optional end_line), replace (start_line, text), insert (after_line 0..N, text).",
            parameters: {
                type: "object",
                properties: {
                    name: { type: "string" },
                    ops: {
                        type: "array",
                        items: {
                            type: "object",
                            properties: {
                                op: { type: "string", enum: ["print", "substitute", "delete", "replace", "insert"] },
                                pattern: { type: "string" },
                                replacement: { type: "string" },
                                global: { type: "boolean" },
                                ignore_case: { type: "boolean" },
                                start_line: { type: "integer" },
                                end_line: { type: "integer" },
                                after_line: { type: "integer" },
                                text: { type: "string" }
                            },
                            required: ["op"]
                        }
                    },
                    dry_run: { type: "boolean", description: "Preview only when true (default true)." }
                },
                required: ["name", "ops"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "append_user_file",
            description: "Appends text to a workspace file (creates the file if it does not exist).",
            parameters: {
                type: "object",
                properties: {
                    name: { type: "string" },
                    content: { type: "string" }
                },
                required: ["name", "content"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "rename_user_file",
            description: "Renames or moves a file within the jailed workspace.",
            parameters: {
                type: "object",
                properties: {
                    old_name: { type: "string" },
                    new_name: { type: "string" }
                },
                required: ["old_name", "new_name"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "delete_user_file",
            description: "Deletes a file from the jailed workspace.",
            parameters: {
                type: "object",
                properties: {
                    name: { type: "string" }
                },
                required: ["name"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "backup_user_file",
            description: "Creates a timestamped backup snapshot of a workspace file under backups/.",
            parameters: {
                type: "object",
                properties: {
                    name: { type: "string" },
                    label: { type: "string", description: "Optional short milestone label (e.g. 'v1_working')." }
                },
                required: ["name"]
            }
        }
    }
];

export const handlers = {
    async list_user_files() {
        const files = await getAllFiles();
        if (!files.length) return "Workspace is empty.";
        return files.map((f) => `${f.name} (${formatBytes(f.size)})`).join("\n");
    },

    async read_user_file(args) {
        if (typeof args.name !== "string" || !args.name.trim()) return "Error: `name` is required.";
        const startLine = Number.isInteger(args.start_line) ? args.start_line : null;
        const endLine = Number.isInteger(args.end_line) ? args.end_line : null;
        const data = await readFileSliceFromDB(args.name.trim(), args.offset, args.max_chars, startLine, endLine);
        const meta = data.mode === "lines"
            ? `[${data.name} lines ${data.start_line}-${data.end_line} of ${data.total_lines} (${data.total_chars} chars)${data.next_line ? `; next_line=${data.next_line}` : ""}]`
            : `[${data.name} offset ${data.offset}..${data.offset + (data.content || "").length} of ${data.total_chars} chars (${data.total_lines} lines)${data.next_offset ? `; next_offset=${data.next_offset}` : ""}]`;
        return `${meta}\n${data.content || ""}`;
    },

    async write_user_file(args) {
        if (typeof args.name !== "string" || !args.name.trim()) return "Error: `name` is required.";
        if (typeof args.content !== "string") return "Error: `content` must be a string.";
        const rec = await writeTextFileToDB(args.name.trim(), args.content, args.type);
        await emit("files:changed", { names: [rec.name] });
        return `Wrote "${rec.name}" (${formatBytes(rec.size)}).`;
    },

    async patch_user_file(args) {
        if (typeof args.name !== "string" || !args.name.trim()) return "Error: `name` is required.";
        const res = await patchFileInDB(args.name.trim(), args.find, args.replace, args.replace_all);
        await emit("files:changed", { names: [res.name] });
        return `Patched "${res.name}" (${res.replacements} replacement(s), ${formatBytes(res.size)}).`;
    },

    async sed_user_file(args) {
        if (typeof args.name !== "string" || !args.name.trim()) return "Error: `name` is required.";
        if (!Array.isArray(args.ops)) return "Error: `ops` must be an array.";
        const dryRun = args.dry_run !== false;
        const res = await sedFileInDB(args.name.trim(), args.ops, dryRun);
        if (!res.dry_run && res.changed) await emit("files:changed", { names: [res.name] });
        const parts = [];
        if (res.printed) parts.push(`${res.printed}${res.printed_truncated ? "[printed output truncated]\n" : ""}`);
        if (!res.changed) {
            parts.push(`No changes to "${res.name}" (${res.ops_applied} op(s) applied).`);
        } else {
            parts.push(res.dry_run
                ? `Dry run for "${res.name}" (${res.ops_applied} op(s)); nothing written. Call again with dry_run=false to apply.\n${res.diff}${res.diff_truncated ? "\n[diff truncated]" : ""}`
                : `Applied ${res.ops_applied} op(s) to "${res.name}" (${formatBytes(res.size)}).`);
        }
        return parts.join("\n");
    },

    async append_user_file(args) {
        if (typeof args.name !== "string" || !args.name.trim()) return "Error: `name` is required.";
        const res = await appendFileInDB(args.name.trim(), args.content);
        await emit("files:changed", { names: [res.name] });
        return `Appended ${res.appended_chars} chars to "${res.name}" (total ${formatBytes(res.size)}).`;
    },

    async rename_user_file(args) {
        const res = await renameFileInDB(args.old_name, args.new_name);
        await emit("files:changed", { names: [args.old_name, res.name] });
        return `Renamed to "${res.name}".`;
    },

    async delete_user_file(args) {
        const res = await deleteFileFromDB(args.name);
        await emit("files:changed", { names: [res.deleted] });
        return `Deleted "${res.deleted}".`;
    },

    async backup_user_file(args) {
        const res = await backupFileInDB(args.name, args.label);
        await emit("files:changed", { names: [res.name] });
        return `Backed up to "${res.name}" (${formatBytes(res.size)}).`;
    }
};
