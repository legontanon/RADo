// LLM memory editor in the settings modal: keys, locks, freeze switches and the audit log, backed by /api/memory.
import { apiJson } from "./api.js";
import { log } from "./logger.js";
import { state } from "./state.js";
import { getLlmMemory, saveLlmMemory } from "./storage.js";
import { MEMORY_KEY as LLAMA_PROPS_KEY } from "./tools/llama.js";

const AUDIT_LIMIT = 50;
const PREVIEW_CHARS = 140;
const SPIKE_CHARS = 1000; // a single write that grows memory by this much is highlighted in the audit log

const keysEl = document.getElementById("memory-keys");
const totalEl = document.getElementById("memory-total");
const msgEl = document.getElementById("memory-msg");
const freezeGlobal = document.getElementById("memory-freeze-global");
const freezeSession = document.getElementById("memory-freeze-session");
const auditBox = document.getElementById("memory-audit-box");
const auditEl = document.getElementById("memory-audit");
const auditActor = document.getElementById("memory-audit-actor");
const auditSession = document.getElementById("memory-audit-session");
const auditKeyChip = document.getElementById("memory-audit-key");

let auditKey = "";

const keyPath = (key) => `/api/memory/${encodeURIComponent(key)}`;
const send = (method, path, body) => apiJson(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
});

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function button(label, className, onClick) {
    const b = el("button", `tiny ${className}`.trim(), label);
    b.addEventListener("click", onClick);
    return b;
}

function showMsg(text, color = "var(--muted)") {
    msgEl.textContent = text;
    msgEl.style.color = color;
}

// Runs one memory action and redraws the panel from the server either way, so a failed toggle snaps back.
async function act(fn, done = "") {
    let text = done;
    let color = "var(--green)";
    try {
        await fn();
    } catch (err) {
        text = err.message;
        color = "var(--red)";
    }
    if (await reload()) showMsg(text, color);
}

const formatTime = (ts) => (ts ? new Date(ts).toLocaleString() : "");
const preview = (value) => (value === null || value === undefined
    ? "∅"
    : value.length > PREVIEW_CHARS ? `${value.slice(0, PREVIEW_CHARS)}…` : value);

// Inline editor used both for a new key (key === null) and for an existing one.
function buildEditor(key, value, onClose) {
    const box = el("div", "memory-editor");
    const keyInput = el("input");
    keyInput.type = "text";
    keyInput.placeholder = "key";
    const area = el("textarea");
    area.rows = 5;
    area.value = value;
    const save = button("Save", "primary", () => {
        const name = key ?? keyInput.value.trim();
        if (!name) return showMsg("A key name is required.", "var(--red)");
        act(() => send("PUT", keyPath(name), { value: area.value }), `Saved "${name}".`);
    });
    const actions = el("div", "memory-actions");
    actions.append(save, button("Cancel", "", onClose));
    if (key === null) box.append(keyInput);
    box.append(area, actions);
    return box;
}

function renderKeys(data) {
    const names = Object.keys(data.keys).sort((a, b) => a.localeCompare(b));
    totalEl.textContent = `${names.length} key${names.length === 1 ? "" : "s"}, ${data.total_chars} chars`;
    freezeGlobal.checked = data.frozen_global;
    freezeSession.checked = data.frozen_session;
    keysEl.textContent = "";
    if (!names.length) keysEl.append(el("div", "memory-meta", "Memory is empty."));
    for (const name of names) {
        const entry = data.keys[name];
        const row = el("div", `memory-row${entry.locked ? " locked" : ""}`);
        const head = el("div", "memory-row-head");
        const title = el("div");
        title.append(el("span", "memory-key", name), " ",
            el("span", "memory-meta", `${entry.chars} chars · ${entry.updated_by || "?"} · ${formatTime(entry.updated_at)}`));

        const lock = el("input");
        lock.type = "checkbox";
        lock.checked = entry.locked;
        lock.addEventListener("change", () => act(() => send("PATCH", `${keyPath(name)}/lock`, { locked: lock.checked })));
        const lockLabel = el("label");
        lockLabel.title = "A locked key cannot be changed or deleted by the model.";
        lockLabel.append(lock, "Lock");

        const value = el("pre", "memory-value", entry.value);
        const actions = el("div", "memory-actions");
        actions.append(
            lockLabel,
            button("Edit", "", () => value.replaceWith(buildEditor(name, entry.value, refreshMemoryPanel))),
            button("History", "", () => { auditKey = name; auditBox.open = true; loadAudit(); }),
            button("Delete", "danger", () => act(() => send("DELETE", keyPath(name)), `Deleted "${name}". Use the audit log to restore it.`))
        );
        head.append(title, actions);
        row.append(head, value);
        keysEl.append(row);
    }
}

function renderAudit(events) {
    auditKeyChip.textContent = auditKey ? `key: ${auditKey} ✕` : "";
    auditKeyChip.classList.toggle("hidden", !auditKey);
    auditEl.textContent = "";
    if (!events.length) auditEl.append(el("div", "memory-meta", "No matching events."));
    for (const ev of events) {
        const row = el("div", `memory-row${ev.blocked ? " blocked" : ""}`);
        const head = el("div", "memory-row-head");
        const title = el("div");
        const delta = `${ev.char_delta > 0 ? "+" : ""}${ev.char_delta}`;
        title.append(
            el("span", "memory-key", `${ev.action} ${ev.key}`), " ",
            el("span", "memory-meta", `${formatTime(ev.ts)} · ${ev.actor}${ev.session_id ? ` · ${ev.session_id}` : ""}${ev.reason ? ` · ${ev.reason}` : ""} · `),
            el("span", `memory-meta${ev.char_delta >= SPIKE_CHARS ? " spike" : ""}`, `${delta} chars`)
        );
        head.append(title);
        // Lock changes and blocked attempts did not change the value, so there is nothing to roll back.
        if (!ev.blocked && ev.old_value !== ev.new_value) {
            const revert = button("Revert", "", () => act(
                () => send("POST", "/api/memory/revert", { event_id: ev.id }),
                `Restored "${ev.key}" to its value before this event.`
            ));
            revert.title = `Restore "${ev.key}" to: ${preview(ev.old_value)}`;
            head.append(revert);
        }
        row.append(head, el("pre", "memory-value", `${preview(ev.old_value)}\n→ ${preview(ev.new_value)}`));
        auditEl.append(row);
    }
}

async function loadAudit() {
    const params = new URLSearchParams({ limit: String(AUDIT_LIMIT) });
    if (auditKey) params.set("key", auditKey);
    if (auditActor.value) params.set("actor", auditActor.value);
    if (auditSession.checked) params.set("session_id", state.activeSessionId);
    try {
        renderAudit((await apiJson(`/api/memory/audit?${params}`)).events);
    } catch (err) {
        showMsg(err.message, "var(--red)");
    }
}

async function reload() {
    try {
        renderKeys(await apiJson(`/api/memory?session_id=${encodeURIComponent(state.activeSessionId)}`));
    } catch (err) {
        showMsg(`Could not load memory: ${err.message}`, "var(--red)");
        return false;
    }
    if (auditBox.open) await loadAudit();
    return true;
}

export async function refreshMemoryPanel() {
    showMsg("");
    await reload();
}

export function initMemoryPanel() {
    document.getElementById("btn-memory-refresh").addEventListener("click", refreshMemoryPanel);
    document.getElementById("btn-memory-add").addEventListener("click", () => {
        if (keysEl.querySelector(".memory-editor.new")) return;
        const editor = buildEditor(null, "", () => editor.remove());
        editor.classList.add("new");
        keysEl.prepend(editor);
    });
    freezeGlobal.addEventListener("change", () => act(() => send("POST", "/api/memory/freeze", { frozen: freezeGlobal.checked })));
    freezeSession.addEventListener("change", () => act(() => send("POST", "/api/memory/freeze", {
        frozen: freezeSession.checked,
        session_id: state.activeSessionId
    })));
    auditBox.addEventListener("toggle", () => { if (auditBox.open) loadAudit(); });
    auditActor.addEventListener("change", loadAudit);
    auditSession.addEventListener("change", loadAudit);
    auditKeyChip.addEventListener("click", () => { auditKey = ""; loadAudit(); });
}

// Memory that older versions kept in localStorage: keys the server lacks are uploaded once, then removed locally.
export async function migrateLocalMemory() {
    const local = getLlmMemory();
    const names = Object.keys(local).filter((key) => key !== LLAMA_PROPS_KEY);
    if (!names.length) return;
    const onServer = (await apiJson("/api/memory")).keys;
    const moved = [];
    for (const key of names) {
        try {
            if (!(key in onServer)) {
                const value = typeof local[key] === "string" ? local[key] : JSON.stringify(local[key]);
                await send("PUT", keyPath(key), { value });
            }
            moved.push(key);
        } catch (err) {
            log.storage.warn(`Could not upload memory key "${key}" to the server; it stays in localStorage.`, err);
        }
    }
    const rest = getLlmMemory();
    for (const key of moved) delete rest[key];
    saveLlmMemory(rest);
}
