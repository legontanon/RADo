// Autonomous client tool collection: CSP-locked Blob Web Worker JS sandbox + workspace fs and journal RPC.
import { log } from "../logger.js";
import { apiJson } from "../api.js";
import { generateId } from "../util.js";
import { getAllFiles, getFileByName, saveFileToDB, writeTextFileToDB, appendFileInDB, patchFileInDB, renameFileInDB, deleteFileFromDB, backupFileInDB } from "../files_db.js";
import { emit } from "../events.js";
import { capToolOutput } from "../tool_output.js";

// Read-only: the server only answers for units in --journal-units. A bare string is taken as the unit.
async function readJournal(options) {
    const opts = typeof options === "string" ? { unit: options } : (options || {});
    const params = new URLSearchParams();
    for (const key of ["unit", "lines", "since", "priority", "grep"]) {
        if (opts[key] !== undefined && opts[key] !== null && opts[key] !== "") params.set(key, String(opts[key]));
    }
    const res = await apiJson(`/api/journal?${params}`);
    return res.text ? res.text.split("\n") : [];
}

async function handleSandboxFsRpc(op, payload = {}) {
    switch (op) {
        case "journalRead":
            return await readJournal(payload);
        case "list":
            return await getAllFiles();
        case "exists": {
            const files = await getAllFiles();
            return files.some((f) => f.name === String(payload.name || "").trim());
        }
        case "read": {
            const rec = await getFileByName(String(payload.name || "").trim(), { required: true });
            return await rec.blob.text();
        }
        case "readBytes": {
            const rec = await getFileByName(String(payload.name || "").trim(), { required: true });
            const buf = await rec.blob.arrayBuffer();
            return new Uint8Array(buf);
        }
        case "write":
            return await writeTextFileToDB(String(payload.name || "").trim(), String(payload.content ?? ""), payload.type);
        case "writeBytes": {
            const bytes = payload.data instanceof Uint8Array ? payload.data : new Uint8Array(payload.data || []);
            const blob = new Blob([bytes], { type: payload.type || "application/octet-stream" });
            const file = new File([blob], String(payload.name || "").trim(), { type: blob.type });
            return await saveFileToDB(file);
        }
        case "append":
            return await appendFileInDB(String(payload.name || "").trim(), String(payload.content ?? ""));
        case "patch":
            return await patchFileInDB(String(payload.name || "").trim(), String(payload.find ?? ""), String(payload.replace ?? ""), Boolean(payload.replaceAll));
        case "rename":
            return await renameFileInDB(String(payload.oldName || "").trim(), String(payload.newName || "").trim());
        case "delete":
            return await deleteFileFromDB(String(payload.name || "").trim());
        case "backup":
            return await backupFileInDB(String(payload.name || "").trim(), String(payload.label || ""));
        default:
            throw new Error(`Unknown fs operation: ${op}`);
    }
}

export function runJsSandbox(code, timeoutMs = 15000) {
    const clampedTimeout = Math.max(500, Math.min(60000, Number(timeoutMs) || 15000));
    return new Promise((resolve) => {
        const runId = generateId("sbx");
        const iframe = document.createElement("iframe");
        iframe.setAttribute("sandbox", "allow-scripts");
        iframe.style.display = "none";

        let settled = false;
        let fsMutated = false;

        const sandboxHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:; connect-src 'none'; img-src 'none'; media-src 'none'; frame-src 'none';"></head><body><script>
            (() => {
                const RUN_ID = ${JSON.stringify(runId)};
                const workerSource = \`
                    const RUN_ID = \${JSON.stringify(RUN_ID)};
                    const logs = [];
                    const pendingFs = new Map();
                    let reqSeq = 0;

                    function safeFormat(val) {
                        if (typeof val === "string") return val;
                        if (typeof val === "bigint") return val.toString() + "n";
                        if (val === undefined) return "undefined";
                        if (val === null) return "null";
                        if (typeof val === "function") return "[Function " + (val.name || "anonymous") + "]";
                        try {
                            const seen = new WeakSet();
                            return JSON.stringify(val, (k, v) => {
                                if (typeof v === "bigint") return v.toString() + "n";
                                if (typeof v === "object" && v !== null) {
                                    if (seen.has(v)) return "[Circular]";
                                    seen.add(v);
                                }
                                return v;
                            }, 2);
                        } catch {
                            return String(val);
                        }
                    }

                    ["log", "info", "warn", "error", "debug"].forEach((m) => {
                        console[m] = (...args) => {
                            logs.push((m === "log" ? "" : "[" + m + "] ") + args.map(safeFormat).join(" "));
                        };
                    });

                    for (const blocked of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "importScripts"]) {
                        try {
                            Object.defineProperty(self, blocked, {
                                value: () => { throw new Error("Network access (" + blocked + ") is disabled in execute_js sandbox. Use web_fetch/web_search tools instead."); },
                                configurable: false,
                                writable: false
                            });
                        } catch {}
                    }

                    function fsCall(op, payload) {
                        return new Promise((res, rej) => {
                            const reqId = "r_" + (++reqSeq);
                            pendingFs.set(reqId, { res, rej });
                            self.postMessage({ type: "sbx_fs_req", runId: RUN_ID, reqId, op, payload });
                        });
                    }

                    const fs = {
                        list: () => fsCall("list", {}),
                        exists: (name) => fsCall("exists", { name }),
                        read: (name) => fsCall("read", { name }),
                        readBytes: (name) => fsCall("readBytes", { name }),
                        write: (name, content, type) => fsCall("write", { name, content, type }),
                        writeBytes: (name, data, type) => fsCall("writeBytes", { name, data, type }),
                        append: (name, content) => fsCall("append", { name, content }),
                        patch: (name, find, replace, replaceAll) => fsCall("patch", { name, find, replace, replaceAll }),
                        rename: (oldName, newName) => fsCall("rename", { oldName, newName }),
                        delete: (name) => fsCall("delete", { name }),
                        remove: (name) => fsCall("delete", { name }),
                        backup: (name, label) => fsCall("backup", { name, label }),
                        async transform(name, fn, outName) {
                            if (typeof fn !== "function") throw new Error("fs.transform requires a function.");
                            const input = await fsCall("read", { name });
                            const output = await fn(input);
                            if (output === undefined || output === null) {
                                return { ok: true, name, written: false, input_chars: input.length };
                            }
                            const target = outName || name;
                            const text = typeof output === "string" ? output : JSON.stringify(output, null, 2);
                            const rec = await fsCall("write", { name: target, content: text });
                            return { ok: true, name: rec.name, written: true, input_chars: input.length, output_chars: text.length, size: rec.size };
                        }
                    };

                    const journal = {
                        read: (options) => fsCall("journalRead", options)
                    };

                    self.onmessage = async (ev) => {
                        const msg = ev.data;
                        if (!msg || msg.runId !== RUN_ID) return;
                        if (msg.type === "sbx_fs_res") {
                            const p = pendingFs.get(msg.reqId);
                            if (p) {
                                pendingFs.delete(msg.reqId);
                                if (msg.ok) p.res(msg.data);
                                else p.rej(new Error(msg.error || "fs error"));
                            }
                            return;
                        }
                        if (msg.type === "sbx_exec") {
                            try {
                                const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
                                let fn;
                                try {
                                    fn = new AsyncFunction("fs", "journal", "return (" + msg.code + ");");
                                } catch {
                                    fn = new AsyncFunction("fs", "journal", msg.code);
                                }
                                const result = await fn(fs, journal);
                                self.postMessage({
                                    type: "sbx_done",
                                    runId: RUN_ID,
                                    result: result !== undefined ? safeFormat(result) : "undefined",
                                    logs
                                });
                            } catch (err) {
                                self.postMessage({
                                    type: "sbx_err",
                                    runId: RUN_ID,
                                    error: err && err.stack ? err.stack : safeFormat(err),
                                    logs
                                });
                            }
                        }
                    };
                \`;

                let worker = null;
                let blobUrl = null;
                try {
                    blobUrl = URL.createObjectURL(new Blob([workerSource], { type: "application/javascript" }));
                    worker = new Worker(blobUrl);
                } catch (err) {
                    parent.postMessage({ type: "sbx_err", runId: RUN_ID, error: "Sandbox worker init failed: " + (err && err.message ? err.message : String(err)), logs: [] }, "*");
                    return;
                }

                worker.onmessage = (ev) => {
                    const msg = ev.data;
                    if (!msg || msg.runId !== RUN_ID) return;
                    if (msg.type === "sbx_done" || msg.type === "sbx_err") {
                        try { worker.terminate(); } catch {}
                        if (blobUrl) URL.revokeObjectURL(blobUrl);
                    }
                    parent.postMessage(msg, "*");
                };

                worker.onerror = (ev) => {
                    try { worker.terminate(); } catch {}
                    if (blobUrl) URL.revokeObjectURL(blobUrl);
                    parent.postMessage({ type: "sbx_err", runId: RUN_ID, error: ev.message || "Worker runtime error", logs: [] }, "*");
                };

                window.addEventListener("message", (ev) => {
                    const msg = ev.data;
                    if (!msg || msg.runId !== RUN_ID) return;
                    if (msg.type === "sbx_exec" || msg.type === "sbx_fs_res") {
                        worker.postMessage(msg);
                    }
                });

                parent.postMessage({ type: "sbx_ready", runId: RUN_ID }, "*");
            })();
        <\/script></body></html>`;

        function cleanup() {
            clearTimeout(timer);
            window.removeEventListener("message", onMessage);
            try { iframe.remove(); } catch {}
        }

        const timer = setTimeout(async () => {
            if (settled) return;
            settled = true;
            cleanup();
            if (fsMutated) {
                try { await emit("files:changed"); }
                catch (err) { log.tools.error("Failed to refresh files after sandbox timeout:", err); }
            }
            resolve({ success: false, error: `Execution timed out (${clampedTimeout}ms)`, logs: [] });
        }, clampedTimeout);

        async function onMessage(ev) {
            if (ev.source !== iframe.contentWindow) return;
            const msg = ev.data;
            if (!msg || msg.runId !== runId) return;

            if (msg.type === "sbx_ready") {
                iframe.contentWindow.postMessage({ type: "sbx_exec", runId, code }, "*");
                return;
            }

            if (msg.type === "sbx_fs_req") {
                try {
                    const data = await handleSandboxFsRpc(msg.op, msg.payload);
                    if (["write", "writeBytes", "append", "patch", "rename", "delete", "backup"].includes(msg.op)) {
                        fsMutated = true;
                        if (settled) {
                            try { await emit("files:changed"); }
                            catch (err) { log.tools.error("Failed to refresh files after sandbox completion:", err); }
                        }
                    }
                    if (!settled && iframe.contentWindow) {
                        iframe.contentWindow.postMessage({ type: "sbx_fs_res", runId, reqId: msg.reqId, ok: true, data }, "*");
                    }
                } catch (err) {
                    if (!settled && iframe.contentWindow) {
                        iframe.contentWindow.postMessage({ type: "sbx_fs_res", runId, reqId: msg.reqId, ok: false, error: err?.message || String(err) }, "*");
                    }
                }
                return;
            }

            if (msg.type === "sbx_done" || msg.type === "sbx_err") {
                if (settled) return;
                settled = true;
                cleanup();
                if (fsMutated) {
                    try { await emit("files:changed"); }
                    catch (err) {
                        resolve({ success: false, error: `Failed to refresh files: ${err.message}`, logs: msg.logs || [] });
                        return;
                    }
                }
                if (msg.type === "sbx_done") {
                    resolve({ success: true, result: msg.result, logs: msg.logs || [] });
                } else {
                    resolve({ success: false, error: msg.error || "Unknown sandbox error", logs: msg.logs || [] });
                }
            }
        }

        window.addEventListener("message", onMessage);
        iframe.srcdoc = sandboxHtml;
        document.body.appendChild(iframe);
    });
}

export const schemas = [
    {
        type: "function",
        function: {
            name: "execute_js",
            description: "Executes JavaScript code in a network-isolated browser sandbox (no DOM/localStorage/fetch access) with an async `fs` API to read/write/transform jailed workspace files directly without clogging chat context. Available `fs` methods: `fs.list()`, `fs.exists(name)`, `fs.read(name)`, `fs.readBytes(name)`, `fs.write(name, content, type?)`, `fs.writeBytes(name, uint8Array, type?)`, `fs.append(name, content)`, `fs.patch(name, find, replace, replaceAll?)`, `fs.transform(name, fn, outName?)`, `fs.rename(oldName, newName)`, `fs.delete(name)`, `fs.backup(name, label?)`. An async `journal` API reads the server's systemd journal without passing it through chat: `journal.read({ unit?, lines?, since?, priority?, grep? })` returns an array of lines, with the same units and filters as `sysjournal_read` (newest `lines` kept, default 200, max 2000; `grep` is a Python regex, prefix `(?i)` to ignore case). Supports async/await and return statements. Output over the inline limit is saved to `outputs/execute_js--<checksum of the code>.txt`, so the same code always uses the same file; the result gives the exact name.",
            parameters: {
                type: "object",
                properties: {
                    code: { type: "string", description: "JavaScript code to execute." },
                    timeout_ms: { type: "integer", description: "Optional timeout in ms (500-60000, default 15000)." }
                },
                required: ["code"]
            }
        }
    }
];

export const handlers = {
    async execute_js(args) {
        if (typeof args.code !== "string") return "Error: `code` must be a string.";
        const res = await runJsSandbox(args.code, args.timeout_ms);
        const parts = [];
        if (res.logs?.length) parts.push("Logs:\n" + res.logs.join("\n"));
        parts.push(res.success ? `Result: ${res.result}` : `Error: ${res.error}`);
        return await capToolOutput(parts.join("\n\n"), "execute_js", args.code);
    }
};