// Entry point: wires the UI modules together and binds the remaining top-level controls.
import { log } from "./logger.js";
import { watchWorkspaceFiles } from "./files_db.js";
import { makeWindowDraggable } from "./window_drag.js";
import { initTasksUI } from "./tasks_ui.js";
import { getTools, loadServerFeatures } from "./tool_registry.js";
import { initFilePeek, openFilePeek, getPeekElements, showLiveText } from "./file_peek.js";
import { initExplorer, renderExplorerTree, syncAllFileViews } from "./explorer.js";
import { initExplorerResize } from "./explorer_resize.js";
import { initChatView, renderActiveSessionChat, appendSystemMessage } from "./chat_view.js";
import { initComposer, insertIntoPrompt, setBusyState } from "./composer.js";
import {
    createNewSession,
    switchToSession,
    duplicateSession,
    deleteSession,
    renameSession,
    exportSessionJson,
    importLlamaChats,
    clearActiveSession,
    compactActiveSession,
    undoLastUserTurn,
    forkAtMessage,
    duplicateMessageAt,
    deleteMessageAt,
    updateContextMeter
} from "./sessions.js";
import { exportSessionLlama } from "./llama_export.js";
import { processUserMessage, stopActiveGeneration } from "./agent_loop.js";
import { initChatSync } from "./chat_sync.js";
import { initSettingsModal, openSettingsModal, isSettingsOpen, requestUpload, refreshSettingsFilesIfOpen } from "./settings_modal.js";
import { migrateLocalMemory } from "./memory_panel.js";
import * as stageTools from "./tools/window.js";
import { loadLlamaProps } from "./tools/llama.js";

const stageWindow = document.getElementById("stage-window");
const stageHeader = document.getElementById("stage-header");
const stageTitle = document.getElementById("stage-title");
const stageBody = document.getElementById("stage-body");
const stageStatus = document.getElementById("stage-status");
const stageDims = document.getElementById("stage-dims");

function bindEvents() {
    initExplorerResize(document.getElementById("explorer-sidebar"), document.getElementById("explorer-resize"));
    initComposer({ onSubmit: processUserMessage, onStop: stopActiveGeneration });
    initChatView({
        actions: {
            fork: forkAtMessage,
            duplicate: duplicateMessageAt,
            remove: deleteMessageAt,
            compact: compactActiveSession,
            undo: undoLastUserTurn
        }
    });

    document.getElementById("btn-new-chat").addEventListener("click", createNewSession);
    document.getElementById("btn-compact").addEventListener("click", compactActiveSession);
    document.getElementById("ctx-meter").addEventListener("click", compactActiveSession);
    document.getElementById("btn-clear-chat").addEventListener("click", clearActiveSession);

    document.getElementById("btn-stage").addEventListener("click", () => {
        if (stageWindow.classList.contains("hidden")) stageTools.showStageWindow();
        else stageTools.closeStage();
    });

    document.getElementById("btn-stage-log").addEventListener("click", async () => {
        await stageTools.flushStageLog();
        openFilePeek(stageTools.STAGE_LOG_FILE);
    });

    document.getElementById("btn-stage-restart").addEventListener("click", async () => {
        const last = stageTools.getLastStageConfig();
        if (!last) return;
        try { await stageTools.renderStage(last); }
        catch (err) { appendSystemMessage(`Stage restart failed: ${err.message}`, true); }
    });

    document.getElementById("btn-stage-close").addEventListener("click", stageTools.closeStage);

    initFilePeek({
        onChange: renderExplorerTree,
        onError: (msg) => appendSystemMessage(msg, true),
        onRun: (file) => stageTools.renderStage({ file, title: file })
    });

    initSettingsModal();

    makeWindowDraggable(stageWindow, stageHeader);

    // Ctrl/Cmd-A inside a floating window selects only that window's body, not the whole page.
    const floatingBodies = [
        { winEl: stageWindow, bodyEl: stageBody },
        getPeekElements()
    ];
    let pointerWindow = null;
    for (const entry of floatingBodies) {
        entry.winEl.addEventListener("pointerdown", () => { pointerWindow = entry; });
    }
    document.addEventListener("pointerdown", (e) => {
        if (!e.target.closest?.(".floating-window")) pointerWindow = null;
    });
    document.addEventListener("keydown", (e) => {
        if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "a") return;
        if (!pointerWindow || pointerWindow.winEl.classList.contains("hidden")) return;
        if (e.target.closest?.("input, textarea, [contenteditable]")) return;
        e.preventDefault();
        const range = document.createRange();
        range.selectNodeContents(pointerWindow.bodyEl);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
    });

    if (typeof ResizeObserver !== "undefined") {
        new ResizeObserver(() => stageTools.updateStageDimsDisplay()).observe(stageBody);
    }
}

// The page has no scrollbars, but focus or scrollIntoView can still push the hidden viewport out of place; undo that.
window.addEventListener("scroll", () => {
    if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
});

async function init() {
    await loadServerFeatures();
    initTasksUI();
    stageTools.initStageUI({
        stageWindow,
        stageHeader,
        stageTitle,
        stageBody,
        stageStatus,
        stageDims,
        onStateChange: renderExplorerTree,
        onLogFlush: (lines) => showLiveText(stageTools.STAGE_LOG_FILE, lines.join("\n"))
    });

    initExplorer({
        chats: {
            create: createNewSession,
            switchTo: switchToSession,
            duplicate: duplicateSession,
            exportJson: exportSessionJson,
            exportLlama: exportSessionLlama,
            importLlama: importLlamaChats,
            rename: renameSession,
            remove: deleteSession
        },
        onError: (msg) => appendSystemMessage(msg, true),
        onUploadRequest: requestUpload,
        insertIntoPrompt,
        openSettings: openSettingsModal,
        isSettingsOpen,
        onFilesSynced: refreshSettingsFilesIfOpen
    });
    bindEvents();
    await migrateLocalMemory().catch((err) => {
        log.storage.warn("Could not move the local LLM memory to the server; it stays in localStorage.", err);
    });
    await initChatSync();
    renderActiveSessionChat();
    updateContextMeter();
    setBusyState();
    renderExplorerTree();
    syncAllFileViews();
    watchWorkspaceFiles(() => syncAllFileViews());
    loadLlamaProps().catch((err) => {
        log.api.warn("Could not load llama-server properties.", err);
        appendSystemMessage(`Could not load llama-server properties: ${err.message}`, true);
    });
    log.system.info(`RADo Modular Frontend ready (${getTools().length} browser tools loaded). Type dbg.help() for logger commands.`);
}

init();
