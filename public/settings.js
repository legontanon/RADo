// settings.js
// Persisted chat endpoint, model, and loop settings.

import { KEYS, readJsonStorage, writeJsonStorage } from "./storage.js";
import { log } from "./logger.js";
import { apiUrl } from "./api.js";

export function defaultEndpoint() {
    return apiUrl("/v1/chat/completions");
}

// Optional per-request sampler overrides; a blank setting means "use the llama-server default".
export const SAMPLER_FIELDS = ["temperature", "presence_penalty", "repeat_penalty", "dry_allowed_length"];

export function getSettings() {
    const saved = readJsonStorage(KEYS.settings, {});
    let endpoint = saved.endpoint || defaultEndpoint();
    if (endpoint.startsWith("/") && location.protocol !== "http:" && location.protocol !== "https:") {
        endpoint = apiUrl(endpoint);
    }
    const maxTurns = Number(saved.maxTurns);
    if (saved.maxTurns !== undefined && (!Number.isSafeInteger(maxTurns) || maxTurns < 1)) {
        log.storage.warn("Invalid saved chat loop limit; using the default of 40.");
    }
    return {
        endpoint,
        model: saved.model || "local-rado",
        maxTurns: Number.isSafeInteger(maxTurns) && maxTurns >= 1 ? maxTurns : 40,
        ctxLimit: Number.isFinite(Number(saved.ctxLimit)) && Number(saved.ctxLimit) >= 1024
            ? Number(saved.ctxLimit)
            : null,
        maxToolOutput: getMaxToolOutput(),
        // Most the model may generate in one turn (thinking, reply and tool-call JSON); 0 means no limit.
        maxTokens: Number.isSafeInteger(saved.maxTokens) && saved.maxTokens > 0 ? saved.maxTokens : 0,
        systemMessage: typeof saved.systemMessage === "string" ? saved.systemMessage : "",
        reasoningEffort: ["low", "medium", "high"].includes(saved.reasoningEffort) ? saved.reasoningEffort : "",
        sampling: Object.fromEntries(
            SAMPLER_FIELDS
                .filter((k) => saved[k] !== undefined && saved[k] !== null && saved[k] !== "" && Number.isFinite(Number(saved[k])))
                .map((k) => [k, Number(saved[k])])
        )
    };
}

let serverMaxToolOutput = 16000;

export function setServerMaxToolOutput(n) {
    if (Number.isSafeInteger(n) && n >= 0) serverMaxToolOutput = n;
}

export const getServerMaxToolOutput = () => serverMaxToolOutput;

// A UI-saved value overrides the server's --max-tool-output default; 0 means "always save to a file".
export function getMaxToolOutput() {
    const saved = readJsonStorage(KEYS.settings, {}).maxToolOutput;
    return Number.isSafeInteger(saved) && saved >= 0 ? saved : serverMaxToolOutput;
}

export function saveSettings(s) {
    writeJsonStorage(KEYS.settings, s);
}
