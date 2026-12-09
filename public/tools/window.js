// Autonomous client tool collection: Stage window, in-Stage dbg logging (stage.log), and stage_eval.
import { LOG_LEVELS, log } from "../logger.js";
import { generateId } from "../util.js";
import { getApiBase } from "../api.js";
import { getFileByName, writeTextFileToDB } from "../files_db.js";
import { bringToFront, fitWindowToViewport } from "../window_drag.js";
import { emit } from "../events.js";

export const STAGE_LOG_FILE = "stage.log";
const STAGE_LOG_MAX_LINES = 2000;

let ui = null; // { stageWindow, stageHeader, stageTitle, stageBody, stageStatus, stageDims, onLogFlush, onStateChange }
let stageLogLines = [];
let stageLogFlushTimer = null;
let stageLogLoaded = false;

let stageRunCounter = 0;
let activeStageSceneId = null;
let lastStageConfig = null;
let stageIframe = null;
const pendingStageEvals = new Map();

export function initStageUI(refs) {
    ui = refs;
}

export function getLastStageConfig() {
    return lastStageConfig;
}

export const isStageOpen = () => !!ui && !ui.stageWindow.classList.contains("hidden");
export const getStageTitle = () => ui?.stageTitle.textContent || "";
export const bringStageToFront = () => { if (ui) bringToFront(ui.stageWindow); };

// Reveals the Stage window without loading a scene.
export function showStageWindow() {
    if (!ui) return;
    ui.stageWindow.classList.remove("hidden");
    bringToFront(ui.stageWindow);
    updateStageDimsDisplay();
    ui.onStateChange?.();
}

function rejectPendingStageEvals(reason) {
    for (const [id, p] of pendingStageEvals.entries()) {
        clearTimeout(p.timer);
        p.reject(new Error(reason));
        pendingStageEvals.delete(id);
    }
}

async function ensureStageLogLoaded() {
    if (stageLogLoaded) return;
    stageLogLoaded = true;
    try {
        const rec = await getFileByName(STAGE_LOG_FILE);
        if (rec) {
            const txt = await rec.blob.text();
            stageLogLines = txt ? txt.split(/\r?\n/).filter(Boolean).slice(-STAGE_LOG_MAX_LINES) : [];
        }
    } catch {}
}

function appendStageLog(domain, level, message) {
    const ts = new Date().toISOString().slice(11, 23);
    const safeDom = String(domain || "app").replace(/[\s\[\]]+/g, "_");
    const safeLvl = String(level || "info").toLowerCase();
    const line = `[${ts}] [${safeDom}:${safeLvl}] ${String(message ?? "")}`;
    stageLogLines.push(line);
    if (stageLogLines.length > STAGE_LOG_MAX_LINES) {
        stageLogLines = stageLogLines.slice(-STAGE_LOG_MAX_LINES);
    }
    scheduleStageLogFlush();
}

function scheduleStageLogFlush() {
    if (stageLogFlushTimer) return;
    stageLogFlushTimer = setTimeout(async () => {
        stageLogFlushTimer = null;
        await flushStageLog();
    }, 400);
}

export async function flushStageLog() {
    if (stageLogFlushTimer) {
        clearTimeout(stageLogFlushTimer);
        stageLogFlushTimer = null;
    }
    try {
        await writeTextFileToDB(STAGE_LOG_FILE, stageLogLines.join("\n") + (stageLogLines.length ? "\n" : ""), "text/plain");
        ui?.onLogFlush?.(stageLogLines);
    } catch (err) {
        log.stage.warn("Failed flushing stage.log:", err.message);
    }
}

export async function clearStageLog() {
    stageLogLines = [];
    stageLogLoaded = true;
    await flushStageLog();
}

function buildStageSrcdoc(rawHtml, sceneId) {
    const baseHref = getApiBase() + "/";
    const shim = `<base href="${baseHref}">
<script>
(() => {
    const SCENE_ID = ${JSON.stringify(sceneId)};
    const LEVELS = { off: 0, error: 1, warn: 2, info: 3, debug: 4, trace: 5 };
    const cfg = { defaultLevel: "debug", domains: {} };

    function safeStr(v) {
        if (typeof v === "string") return v;
        if (typeof v === "bigint") return v.toString() + "n";
        if (v === undefined) return "undefined";
        if (v === null) return "null";
        if (v instanceof Error) return v.stack || v.message;
        try {
            const seen = new WeakSet();
            return JSON.stringify(v, (k, val) => {
                if (typeof val === "bigint") return val.toString() + "n";
                if (typeof val === "object" && val !== null) {
                    if (seen.has(val)) return "[Circular]";
                    seen.add(val);
                }
                return val;
            });
        } catch {
            return String(v);
        }
    }

    function emit(domain, level, args) {
        const eff = LEVELS[cfg.domains[domain] || cfg.defaultLevel] ?? 4;
        const lv = LEVELS[level] ?? 3;
        if (lv === 0 || lv > eff) return;
        const msg = args.map(safeStr).join(" ");
        try { parent.postMessage({ type: "stage_log", sceneId: SCENE_ID, domain, level, message: msg }, "*"); } catch {}
    }

    function makeDomain(d) {
        return {
            error: (...a) => emit(d, "error", a),
            warn: (...a) => emit(d, "warn", a),
            info: (...a) => emit(d, "info", a),
            debug: (...a) => emit(d, "debug", a),
            trace: (...a) => emit(d, "trace", a)
        };
    }

    const dbg = Object.assign(makeDomain("app"), {
        domain: (d) => makeDomain(String(d || "app")),
        level: (l) => { if (l in LEVELS) cfg.defaultLevel = l; },
        set: (d, l) => { if (l in LEVELS) { if (d === "*") { cfg.defaultLevel = l; cfg.domains = {}; } else cfg.domains[d] = l; } },
        mute: (...ds) => ds.forEach((d) => { cfg.domains[d] = "off"; }),
        solo: (...ds) => { cfg.defaultLevel = "off"; cfg.domains = {}; ds.forEach((d) => { cfg.domains[d] = "debug"; }); },
        clear: () => { try { parent.postMessage({ type: "stage_log_clear", sceneId: SCENE_ID }, "*"); } catch {} }
    });
    window.dbg = dbg;
    window.stageLog = dbg;

    ["log", "info", "warn", "error", "debug"].forEach((m) => {
        const orig = console[m]?.bind(console);
        console[m] = (...args) => {
            emit("console", m === "log" ? "info" : m, args);
            if (orig) orig(...args);
        };
    });

    window.addEventListener("error", (ev) => {
        const msg = ev.error?.stack || (ev.message + " (" + ev.filename + ":" + ev.lineno + ")");
        try { parent.postMessage({ type: "stage_error", sceneId: SCENE_ID, message: msg }, "*"); } catch {}
    });

    window.addEventListener("unhandledrejection", (ev) => {
        const r = ev.reason;
        const msg = r && r.stack ? r.stack : safeStr(r);
        try { parent.postMessage({ type: "stage_error", sceneId: SCENE_ID, message: "UnhandledRejection: " + msg }, "*"); } catch {}
    });

    window.addEventListener("message", async (ev) => {
        const msg = ev.data;
        if (!msg || msg.type !== "stage_eval_req" || msg.sceneId !== SCENE_ID) return;
        try {
            const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
            let fn;
            try {
                fn = new AsyncFunction("return (" + msg.code + ");");
            } catch {
                fn = new AsyncFunction(msg.code);
            }
            const val = await fn();
            parent.postMessage({
                type: "stage_eval_res",
                sceneId: SCENE_ID,
                evalId: msg.evalId,
                ok: true,
                result: val !== undefined ? safeStr(val) : "undefined"
            }, "*");
        } catch (err) {
            parent.postMessage({
                type: "stage_eval_res",
                sceneId: SCENE_ID,
                evalId: msg.evalId,
                ok: false,
                error: err && err.stack ? err.stack : safeStr(err)
            }, "*");
        }
    });
})();
<\/script>`;

    const htmlStr = String(rawHtml || "");
    if (/<head[^>]*>/i.test(htmlStr)) {
        return htmlStr.replace(/<head[^>]*>/i, (m) => `${m}\n${shim}`);
    }
    if (/<html[^>]*>/i.test(htmlStr)) {
        return htmlStr.replace(/<html[^>]*>/i, (m) => `${m}\n<head>${shim}</head>`);
    }
    return `<!DOCTYPE html><html><head><meta charset="UTF-8">${shim}</head><body>${htmlStr}</body></html>`;
}

function replaceStageIframe() {
    if (ui?.stageBody) ui.stageBody.innerHTML = "";
    stageIframe = null;
}

export function updateStageDimsDisplay() {
    if (!ui) return;
    ui.stageDims.textContent = `viewport ${ui.stageBody.clientWidth}×${ui.stageBody.clientHeight}`;
}

function applyStageViewportSize(width, height) {
    if (!ui) return;
    const reqW = Number(width);
    const reqH = Number(height);
    if (!Number.isFinite(reqW) && !Number.isFinite(reqH)) return;
    const headerH = ui.stageHeader.offsetHeight || 36;
    const footerH = ui.stageWindow.querySelector(".win-footer")?.offsetHeight || 26;
    const borderPad = 2;
    if (Number.isFinite(reqW) && reqW >= 240) {
        const outerW = Math.min(window.innerWidth - 24, Math.round(reqW + borderPad));
        ui.stageWindow.style.width = `${outerW}px`;
    }
    if (Number.isFinite(reqH) && reqH >= 180) {
        const outerH = Math.min(window.innerHeight - 24, Math.round(reqH + headerH + footerH + borderPad));
        ui.stageWindow.style.height = `${outerH}px`;
    }
    fitWindowToViewport(ui.stageWindow);
    updateStageDimsDisplay();
}

export async function renderStage(opts = {}) {
    if (!ui) throw new Error("Stage UI not initialized.");
    await ensureStageLogLoaded();
    let html = opts.html;
    let title = opts.title || opts.file || "Stage";

    if (opts.file) {
        const rec = await getFileByName(String(opts.file).trim());
        if (!rec) throw new Error(`Stage file "${opts.file}" not found in workspace.`);
        html = await rec.blob.text();
        title = opts.title || rec.name;
    }
    if (typeof html !== "string" || !html.trim()) {
        throw new Error("show_in_window requires either `file` or non-empty `html`.");
    }

    if (opts.clear_log) {
        await clearStageLog();
    }

    lastStageConfig = { ...opts };
    ui.stageWindow.classList.remove("hidden");
    bringToFront(ui.stageWindow);
    applyStageViewportSize(opts.width, opts.height);

    stageRunCounter += 1;
    rejectPendingStageEvals("Stage scene reloaded");
    const sceneId = generateId(`scene${stageRunCounter}`);
    activeStageSceneId = sceneId;

    replaceStageIframe();
    const iframe = document.createElement("iframe");
    iframe.setAttribute("sandbox", "allow-scripts allow-pointer-lock");
    iframe.srcdoc = buildStageSrcdoc(html, sceneId);
    ui.stageBody.appendChild(iframe);
    stageIframe = iframe;

    ui.stageTitle.textContent = title;
    ui.stageStatus.textContent = `Running (#${stageRunCounter})`;
    ui.stageStatus.className = "ok";
    updateStageDimsDisplay();
    ui.onStateChange?.();

    appendStageLog("stage", "info", `--- Run #${stageRunCounter}: ${title} (${ui.stageBody.clientWidth}x${ui.stageBody.clientHeight}) ---`);
    setTimeout(() => {
        try { iframe.contentWindow?.focus(); } catch {}
    }, 60);
}

export function closeStage() {
    rejectPendingStageEvals("Stage window closed");
    activeStageSceneId = null;
    replaceStageIframe();
    if (ui) {
        ui.stageStatus.textContent = "Closed";
        ui.stageStatus.className = "";
        ui.stageWindow.classList.add("hidden");
        ui.onStateChange?.();
    }
    log.stage.debug("Closed Stage window and stopped iframe");
}

export function evalInStage(code, timeoutMs = 5000) {
    const clamped = Math.max(500, Math.min(30000, Number(timeoutMs) || 5000));
    return new Promise((resolve, reject) => {
        if (!stageIframe || !activeStageSceneId || !ui || ui.stageWindow.classList.contains("hidden")) {
            return reject(new Error("Stage window is not currently running a scene."));
        }
        const evalId = generateId("seval");
        const timer = setTimeout(() => {
            pendingStageEvals.delete(evalId);
            reject(new Error(`stage_eval timed out (${clamped}ms)`));
        }, clamped);
        pendingStageEvals.set(evalId, { resolve, reject, timer });
        try {
            stageIframe.contentWindow.postMessage({
                type: "stage_eval_req",
                sceneId: activeStageSceneId,
                evalId,
                code: String(code || "")
            }, "*");
        } catch (err) {
            clearTimeout(timer);
            pendingStageEvals.delete(evalId);
            reject(err);
        }
    });
}

window.addEventListener("message", (ev) => {
    if (!stageIframe || ev.source !== stageIframe.contentWindow) return;
    const data = ev.data;
    if (!data || data.sceneId !== activeStageSceneId) return;

    if (data.type === "stage_log") {
        appendStageLog(data.domain || "app", data.level || "info", data.message || "");
        log.stage.debug(`[${data.domain}:${data.level}]`, data.message);
    } else if (data.type === "stage_log_clear") {
        clearStageLog();
    } else if (data.type === "stage_eval_res") {
        const pending = pendingStageEvals.get(data.evalId);
        if (pending) {
            clearTimeout(pending.timer);
            pendingStageEvals.delete(data.evalId);
            if (data.ok) pending.resolve(data.result);
            else pending.reject(new Error(data.error || "stage_eval failed"));
        }
    } else if (data.type === "stage_error") {
        appendStageLog("error", "error", data.message || "Runtime error");
        if (ui) {
            ui.stageStatus.textContent = `Error: ${String(data.message || "").slice(0, 120)}`;
            ui.stageStatus.className = "err";
        }
        log.stage.error("Stage runtime error:", data.message);
    }
});

export const schemas = [
    {
        type: "function",
        function: {
            name: "show_in_window",
            description: "Displays an HTML/Canvas/SVG/Three.js scene in the Stage window. Always prefer saving to a workspace file first and passing `file`; use inline `html` only for quick throwaway tests. `width` and `height` size the inner iframe viewport (excluding window chrome).",
            parameters: {
                type: "object",
                properties: {
                    file: { type: "string", description: "Preferred: workspace-relative .html file to load into Stage." },
                    html: { type: "string", description: "Optional inline HTML (use only for quick tests)." },
                    title: { type: "string", description: "Window title." },
                    width: { type: "integer", description: "Inner viewport width in pixels." },
                    height: { type: "integer", description: "Inner viewport height in pixels." },
                    clear_log: { type: "boolean", description: "If true, clears stage.log before running." }
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "stage_eval",
            description: "Executes JavaScript inside the live Stage window iframe to inspect DOM/Canvas/game state or trigger interactions, returning the JSON-serialized result.",
            parameters: {
                type: "object",
                properties: {
                    code: { type: "string", description: "JavaScript expression or async function body to run in the live Stage window." },
                    timeout_ms: { type: "integer", description: "Optional timeout in ms (500-30000, default 5000)." }
                },
                required: ["code"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "read_stage_log",
            description: "Reads recent lines from stage.log captured from the Stage window's dbg/console/error output.",
            parameters: {
                type: "object",
                properties: {
                    tail_lines: { type: "integer", description: "Number of trailing lines to return (default 80)." },
                    domain: { type: "string", description: "Optional domain filter (e.g. 'physics', 'console', 'error')." },
                    min_level: { type: "string", description: "Optional minimum level (error|warn|info|debug|trace)." },
                    clear: { type: "boolean", description: "If true, clears stage.log after reading." }
                }
            }
        }
    }
];

export const handlers = {
    async show_in_window(args) {
        await renderStage(args);
        await emit("stage:updated");
        return `Displayed in Stage window (run #${stageRunCounter}, inner viewport ${ui.stageBody.clientWidth}x${ui.stageBody.clientHeight}).`;
    },

    async stage_eval(args) {
        if (typeof args.code !== "string" || !args.code.trim()) return "Error: `code` is required.";
        const res = await evalInStage(args.code, args.timeout_ms);
        const s = String(res ?? "undefined");
        return s.length > 16000 ? s.slice(0, 16000) + `\n... [truncated ${s.length - 16000} chars]` : s;
    },

    async read_stage_log(args) {
        await ensureStageLogLoaded();
        await flushStageLog();
        let lines = [...stageLogLines];
        if (args.domain) {
            const needle = `[${String(args.domain).toLowerCase()}:`;
            lines = lines.filter((l) => l.toLowerCase().includes(needle));
        }
        if (args.min_level && args.min_level in LOG_LEVELS) {
            const maxNum = LOG_LEVELS[args.min_level];
            lines = lines.filter((l) => {
                const m = l.match(/\[[^:\]]+:([a-z]+)\]/i);
                const lv = m ? (LOG_LEVELS[m[1].toLowerCase()] ?? 3) : 3;
                return lv <= maxNum;
            });
        }
        const tail = Math.max(1, Math.min(500, Number(args.tail_lines) || 80));
        const slice = lines.slice(-tail);
        if (args.clear) await clearStageLog();
        return slice.length ? slice.join("\n") : "(stage.log is empty)";
    }
};