// logger.js
// Domain-scoped console logger (window.dbg / window.radoLog).

import { apiJson } from "./api.js";
import { KEYS, readJsonStorage, writeJsonStorage } from "./storage.js";

export const LOG_LEVELS = { off: 0, error: 1, warn: 2, info: 3, debug: 4, trace: 5 };
export const LOG_DOMAINS = ["api", "chat", "tools", "sandbox", "storage", "stage", "ui", "system"];

const defaultLogConfig = () => ({ defaultLevel: "info", domains: {} });
let logConfig = readJsonStorage(KEYS.logConfig, defaultLogConfig());
if (!logConfig || typeof logConfig !== "object") logConfig = defaultLogConfig();
if (!logConfig.domains || typeof logConfig.domains !== "object") logConfig.domains = {};

function saveLogConfig() {
    writeJsonStorage(KEYS.logConfig, logConfig);
}

function effectiveLevel(domain) {
    const lvl = logConfig.domains[domain] || logConfig.defaultLevel || "info";
    return LOG_LEVELS[lvl] ?? LOG_LEVELS.info;
}

function emitLog(domain, level, args) {
    const lvlNum = LOG_LEVELS[level] ?? LOG_LEVELS.info;
    if (lvlNum === 0 || lvlNum > effectiveLevel(domain)) return;
    const prefix = `[rado:${domain}:${level}]`;
    const fn = level === "error" ? console.error
        : level === "warn" ? console.warn
        : level === "debug" || level === "trace" ? console.debug
        : console.info;
    fn(prefix, ...args);
}

export const log = {};
for (const d of LOG_DOMAINS) {
    log[d] = {
        error: (...a) => emitLog(d, "error", a),
        warn: (...a) => emitLog(d, "warn", a),
        info: (...a) => emitLog(d, "info", a),
        debug: (...a) => emitLog(d, "debug", a),
        trace: (...a) => emitLog(d, "trace", a)
    };
}

export const dbgApi = {
    help() {
        console.info([
            "RADo Console Logger (dbg / radoLog):",
            "  dbg.level('debug')           Set global default level (off|error|warn|info|debug|trace)",
            "  dbg.set('api', 'trace')      Set level for a domain (" + LOG_DOMAINS.join(", ") + ", or '*')",
            "  dbg.solo('api', 'tools')     Mute all except specified domains at debug",
            "  dbg.mute('ui', 'stage')      Mute specific domains",
            "  dbg.status()                 Show current config",
            "  dbg.reset()                  Restore defaults",
            "  dbg.trace()                  List server tracepoints and whether they are on",
            "  dbg.trace('tool-args', true) Switch a server tracepoint on/off at runtime ('*' = all)"
        ].join("\n"));
    },
    async trace(name, enabled = true) {
        const data = name === undefined
            ? await apiJson("/api/trace")
            : await apiJson("/api/trace", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name, enabled: Boolean(enabled) })
            });
        console.table(data.tracepoints);
        return data.tracepoints;
    },
    level(lvl) {
        if (!(lvl in LOG_LEVELS)) return console.warn("Invalid level:", lvl);
        logConfig.defaultLevel = lvl;
        saveLogConfig();
        return this.status();
    },
    set(domain, lvl) {
        if (!(lvl in LOG_LEVELS)) return console.warn("Invalid level:", lvl);
        if (domain === "*") {
            logConfig.defaultLevel = lvl;
            logConfig.domains = {};
        } else {
            logConfig.domains[domain] = lvl;
        }
        saveLogConfig();
        return this.status();
    },
    solo(...domains) {
        logConfig.defaultLevel = "off";
        logConfig.domains = {};
        domains.forEach((d) => { logConfig.domains[d] = "debug"; });
        saveLogConfig();
        return this.status();
    },
    mute(...domains) {
        domains.forEach((d) => { logConfig.domains[d] = "off"; });
        saveLogConfig();
        return this.status();
    },
    status() {
        const out = { defaultLevel: logConfig.defaultLevel, domains: { ...logConfig.domains } };
        console.info("[rado:logger]", out);
        return out;
    },
    reset() {
        logConfig = defaultLogConfig();
        saveLogConfig();
        return this.status();
    }
};

window.dbg = dbgApi;
window.radoLog = dbgApi;
