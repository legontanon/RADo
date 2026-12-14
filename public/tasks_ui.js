// Browser UI for server-side tasks (/api/tasks*). Only works when the server runs with --with-tasks.
import { apiJson } from "./api.js";

const POLL_MS = 1500;

const modal = document.getElementById("tasks-modal");
const disabledBox = document.getElementById("tasks-disabled");
const enabledBox = document.getElementById("tasks-enabled");
const codeInput = document.getElementById("task-code");
const nameInput = document.getElementById("task-name");
const timeoutInput = document.getElementById("task-timeout");
const runBtn = document.getElementById("btn-run-task");
const msg = document.getElementById("task-msg");
const listEl = document.getElementById("task-list");
const resultEl = document.getElementById("task-result");

let pollTimer = null;
let selectedId = null;

function setMsg(text) {
    msg.textContent = text;
}

function stopPolling() {
    if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
    }
}

function formatResult(r) {
    if (r.status === "running") return `Task ${r.id} is running...`;
    const lines = [
        `ok: ${r.ok}  exit_code: ${r.exit_code}  timed_out: ${r.timed_out}  duration_ms: ${r.duration_ms}`,
    ];
    if (r.error) lines.push(`error: ${r.error}`);
    lines.push("--- stdout" + (r.stdout_truncated ? " (truncated)" : "") + " ---", r.stdout || "");
    lines.push("--- stderr" + (r.stderr_truncated ? " (truncated)" : "") + " ---", r.stderr || "");
    return lines.join("\n");
}

async function showResult(id) {
    stopPolling();
    selectedId = id;
    try {
        const r = await apiJson(`/api/tasks/result?id=${encodeURIComponent(id)}`);
        const keepTop = resultEl.scrollTop;
        resultEl.textContent = formatResult(r);
        resultEl.scrollTop = keepTop;
        if (r.status === "running") {
            pollTimer = setTimeout(() => showResult(id), POLL_MS);
        } else {
            await loadList();
        }
    } catch (err) {
        resultEl.textContent = `Error: ${err.message}`;
    }
}

async function loadList() {
    const data = await apiJson("/api/tasks");
    const tasks = Array.isArray(data.tasks) ? data.tasks : [];
    const keepTop = listEl.scrollTop;
    listEl.replaceChildren();
    if (!tasks.length) {
        listEl.textContent = "No tasks yet.";
        return;
    }
    for (const t of tasks) {
        const row = document.createElement("div");
        row.className = "modal-file-row";
        const label = document.createElement("span");
        label.textContent = t.id + (t.id === selectedId ? "  (selected)" : "");
        const status = document.createElement("span");
        status.textContent = t.status;
        status.style.color = "var(--muted)";
        const open = document.createElement("button");
        open.textContent = "View";
        open.addEventListener("click", () => showResult(t.id));
        row.append(label, status, open);
        listEl.append(row);
    }
    listEl.scrollTop = keepTop;
}

async function runTask() {
    const code = codeInput.value;
    if (!code.trim()) {
        setMsg("Enter a script first.");
        return;
    }
    runBtn.disabled = true;
    setMsg("Submitting...");
    try {
        const timeout_s = Number(timeoutInput.value) || 30;
        const started = await apiJson("/api/tasks/run", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: nameInput.value.trim() || undefined, code, timeout_s }),
        });
        setMsg(`Started ${started.id}`);
        await loadList();
        showResult(started.id);
    } catch (err) {
        setMsg(`Error: ${err.message}`);
    } finally {
        runBtn.disabled = false;
    }
}

async function openTasksModal() {
    stopPolling();
    setMsg("");
    resultEl.textContent = "";
    modal.classList.remove("hidden");
    disabledBox.classList.add("hidden");
    enabledBox.classList.add("hidden");
    try {
        await loadList();
        enabledBox.classList.remove("hidden");
    } catch {
        disabledBox.classList.remove("hidden");
    }
}

function closeTasksModal() {
    stopPolling();
    modal.classList.add("hidden");
}

export function initTasksUI() {
    document.getElementById("btn-tasks").addEventListener("click", openTasksModal);
    document.getElementById("btn-close-tasks").addEventListener("click", closeTasksModal);
    document.getElementById("btn-refresh-tasks").addEventListener("click", () => loadList().catch((e) => setMsg(`Error: ${e.message}`)));
    runBtn.addEventListener("click", runTask);
    modal.addEventListener("click", (e) => {
        if (e.target === modal) closeTasksModal();
    });
}
