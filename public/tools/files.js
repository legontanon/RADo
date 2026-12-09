// Tool schemas for jailed workspace file operations. They run on the server (tools/chat_tools.py), not in the browser.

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
