// Settings modal (endpoint, model, limits, LLM memory, shell command tools, workspace file list) and file uploads.
import { initMemoryPanel, refreshMemoryPanel } from "./memory_panel.js";
import { initCommandsPanel, refreshCommandsPanel } from "./commands_panel.js";
import { formatBytes, isHtmlFileName } from "./util.js";
import { getApiBase, apiUrl } from "./api.js";
import { defaultEndpoint, getSettings, saveSettings, SAMPLER_FIELDS } from "./settings.js";
import { saveFileToDB, deleteFileFromDB } from "./files_db.js";
import { state } from "./state.js";
import { openFilePeek } from "./file_peek.js";
import { renderExplorerTree, syncAllFileViews, startNewEmptyFileFlow } from "./explorer.js";
import { appendSystemMessage } from "./chat_view.js";
import { updateContextMeter } from "./sessions.js";
import * as stageTools from "./tools/window.js";

const settingsModal = document.getElementById("settings-modal");
const cfgEndpoint = document.getElementById("cfg-endpoint");
const cfgModel = document.getElementById("cfg-model");
const cfgReasoningEffort = document.getElementById("cfg-reasoning-effort");
const cfgCtx = document.getElementById("cfg-ctx");
const cfgMaxTurns = document.getElementById("cfg-max-turns");
const cfgMaxToolOutput = document.getElementById("cfg-max-tool-output");
const cfgMaxTokens = document.getElementById("cfg-max-tokens");
const cfgSystemMessage = document.getElementById("cfg-system-message");
const samplerInputs = Object.fromEntries(SAMPLER_FIELDS.map((k) => [k, document.getElementById(`cfg-${k.replaceAll("_", "-")}`)]));
const settingsMsg = document.getElementById("settings-msg");
const modalFileList = document.getElementById("modal-file-list");
const dropOverlay = document.getElementById("drop-overlay");
const fileInput = document.getElementById("file-input");
const settingsTabPanels = [
    ["settings-tab-general", "settings-panel-general"],
    ["settings-tab-files", "settings-panel-files"],
    ["settings-tab-memory", "settings-panel-memory"],
    ["settings-tab-commands", "settings-panel-commands"]
].map(([tabId, panelId]) => ({
    tab: document.getElementById(tabId),
    panel: document.getElementById(panelId)
}));

function selectSettingsTab(selected) {
    for (const { tab, panel } of settingsTabPanels) {
        const active = tab === selected;
        tab.ariaSelected = String(active);
        tab.tabIndex = active ? 0 : -1;
        tab.classList.toggle("active", active);
        panel.hidden = !active;
    }
}

export function isSettingsOpen() {
    return !settingsModal.classList.contains("hidden");
}

export function requestUpload() {
    fileInput.click();
}

export function refreshSettingsFilesIfOpen() {
    if (isSettingsOpen()) renderSettingsModalFiles();
}

function renderSettingsModalFiles() {
    const keepTop = modalFileList.scrollTop;
    renderSettingsModalFileRows();
    modalFileList.scrollTop = keepTop;
}

function renderSettingsModalFileRows() {
    modalFileList.innerHTML = "";
    if (state.middlemanOffline) {
        modalFileList.innerHTML = `<div class="offline-banner">Middleman offline at <code>${getApiBase()}</code></div>`;
        return;
    }
    if (!state.cachedFiles.length) {
        modalFileList.innerHTML = `<div style="color:var(--muted);font-size:12px;">No files in workspace.</div>`;
        return;
    }
    for (const f of state.cachedFiles) {
        const row = document.createElement("div");
        row.className = "modal-file-row";
        const info = document.createElement("span");
        info.textContent = `${f.name} (${formatBytes(f.size)})`;
        const acts = document.createElement("div");
        acts.style.cssText = "display:flex;gap:5px;";

        if (isHtmlFileName(f.name)) {
            const bRun = document.createElement("button");
            bRun.className = "tiny primary";
            bRun.textContent = "▶ Run";
            bRun.onclick = async () => {
                settingsModal.classList.add("hidden");
                try { await stageTools.renderStage({ file: f.name, title: f.name }); }
                catch (err) { appendSystemMessage(err.message, true); }
            };
            acts.appendChild(bRun);
        }

        const bPeek = document.createElement("button");
        bPeek.className = "tiny";
        bPeek.textContent = "Peek";
        bPeek.onclick = () => { settingsModal.classList.add("hidden"); openFilePeek(f.name); };

        const bDl = document.createElement("button");
        bDl.className = "tiny";
        bDl.textContent = "Download";
        bDl.onclick = () => {
            const a = document.createElement("a");
            a.href = apiUrl(`/api/files/raw?name=${encodeURIComponent(f.name)}&download=1`);
            a.download = f.name.split("/").pop();
            a.click();
        };

        const bDel = document.createElement("button");
        bDel.className = "tiny danger";
        bDel.textContent = "Delete";
        bDel.onclick = async () => {
            try {
                await deleteFileFromDB(f.name);
                await syncAllFileViews();
            } catch (err) {
                appendSystemMessage(`Delete failed: ${err.message}`, true);
            }
        };

        acts.append(bPeek, bDl, bDel);
        row.append(info, acts);
        modalFileList.appendChild(row);
    }
}

export async function openSettingsModal() {
    const cfg = getSettings();
    cfgEndpoint.value = cfg.endpoint;
    cfgModel.value = cfg.model;
    cfgReasoningEffort.value = cfg.reasoningEffort;
    cfgCtx.value = cfg.ctxLimit === null ? "" : String(cfg.ctxLimit);
    cfgMaxTurns.value = String(cfg.maxTurns);
    cfgMaxToolOutput.value = String(cfg.maxToolOutput);
    cfgMaxTokens.value = String(cfg.maxTokens);
    cfgSystemMessage.value = cfg.systemMessage;
    for (const k of SAMPLER_FIELDS) samplerInputs[k].value = cfg.sampling[k] ?? "";
    settingsMsg.textContent = "";
    settingsModal.classList.remove("hidden");
    refreshMemoryPanel();
    refreshCommandsPanel();
    await syncAllFileViews();
    renderSettingsModalFiles();
    renderExplorerTree();
}

export function saveSettingsFromModal() {
    const ctxRaw = cfgCtx.value.trim();
    const ctxLimit = Number(ctxRaw);
    if (ctxRaw !== "" && (!Number.isFinite(ctxLimit) || ctxLimit < 1024)) {
        settingsMsg.textContent = "Context limit must be at least 1024 tokens, or blank.";
        settingsMsg.style.color = "var(--red)";
        return;
    }
    const maxTurns = Number(cfgMaxTurns.value);
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 1) {
        settingsMsg.textContent = "Main chat loop limit must be a positive whole number.";
        settingsMsg.style.color = "var(--red)";
        return;
    }
    const maxToolOutput = Number(cfgMaxToolOutput.value);
    if (cfgMaxToolOutput.value.trim() === "" || !Number.isSafeInteger(maxToolOutput) || maxToolOutput < 0) {
        settingsMsg.textContent = "Max tool output must be a whole number of characters (0 = always save to a file).";
        settingsMsg.style.color = "var(--red)";
        return;
    }
    const maxTokens = Number(cfgMaxTokens.value.trim() || 0);
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) {
        settingsMsg.textContent = "Max tokens per turn must be a whole number (0 = no limit).";
        settingsMsg.style.color = "var(--red)";
        return;
    }
    const sampling = {};
    for (const k of SAMPLER_FIELDS) {
        const raw = samplerInputs[k].value.trim();
        if (raw === "") continue;
        if (!Number.isFinite(Number(raw))) {
            settingsMsg.textContent = `Invalid number for ${k.replaceAll("_", " ")}.`;
            settingsMsg.style.color = "var(--red)";
            return;
        }
        sampling[k] = Number(raw);
    }
    const systemMessageChanged = cfgSystemMessage.value !== getSettings().systemMessage;
    saveSettings({
        ...sampling,
        endpoint: cfgEndpoint.value.trim() || defaultEndpoint(),
        model: cfgModel.value.trim() || "local-rado",
        reasoningEffort: cfgReasoningEffort.value,
        ctxLimit: ctxRaw === "" ? null : ctxLimit,
        maxTurns,
        maxToolOutput,
        maxTokens,
        systemMessage: cfgSystemMessage.value
    });
    if (systemMessageChanged) state.lastExactTokens = null;
    updateContextMeter();
    settingsMsg.style.color = "var(--green)";
    settingsMsg.textContent = "Saved.";
}

async function handleFileUploads(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    for (const f of files) {
        try {
            const rec = await saveFileToDB(f);
            appendSystemMessage(`Uploaded "${rec.name}" (${formatBytes(rec.size)}) to workspace.`);
        } catch (err) {
            appendSystemMessage(`Upload failed for "${f.name}": ${err.message}`, true);
        }
    }
    await syncAllFileViews();
}

export function initSettingsModal() {
    const settingsTabs = settingsTabPanels.map(({ tab }) => tab);
    for (const [index, tab] of settingsTabs.entries()) {
        tab.addEventListener("click", () => selectSettingsTab(tab));
        tab.addEventListener("keydown", (event) => {
            let next;
            if (event.key === "ArrowRight") next = (index + 1) % settingsTabs.length;
            else if (event.key === "ArrowLeft") next = (index - 1 + settingsTabs.length) % settingsTabs.length;
            else if (event.key === "Home") next = 0;
            else if (event.key === "End") next = settingsTabs.length - 1;
            else return;
            event.preventDefault();
            const target = settingsTabs[next];
            selectSettingsTab(target);
            target.focus();
        });
    }

    document.getElementById("btn-upload").addEventListener("click", requestUpload);
    document.getElementById("btn-modal-upload").addEventListener("click", requestUpload);
    document.getElementById("btn-modal-new-file").addEventListener("click", () => {
        settingsModal.classList.add("hidden");
        startNewEmptyFileFlow();
    });

    document.getElementById("btn-settings").addEventListener("click", openSettingsModal);
    document.getElementById("btn-close-settings").addEventListener("click", () => {
        settingsModal.classList.add("hidden");
        renderExplorerTree();
    });
    settingsModal.addEventListener("click", (e) => {
        if (e.target === settingsModal) {
            settingsModal.classList.add("hidden");
            renderExplorerTree();
        }
    });

    document.getElementById("btn-save-settings").addEventListener("click", saveSettingsFromModal);

    initMemoryPanel();
    initCommandsPanel();

    fileInput.addEventListener("change", (e) => {
        handleFileUploads(e.target.files);
        e.target.value = "";
    });

    let dragDepth = 0;
    window.addEventListener("dragenter", (e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
            dragDepth += 1;
            dropOverlay.classList.remove("hidden");
        }
    });
    window.addEventListener("dragover", (e) => {
        if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
    });
    window.addEventListener("dragleave", () => {
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) dropOverlay.classList.add("hidden");
    });
    window.addEventListener("drop", (e) => {
        e.preventDefault();
        dragDepth = 0;
        dropOverlay.classList.add("hidden");
        if (e.dataTransfer?.files?.length) handleFileUploads(e.dataTransfer.files);
    });
}
