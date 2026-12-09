// File Peek floating window: read-only/edit view of a workspace file (text, Markdown, image, binary).
// App actions use initFilePeek callbacks; workspace changes use the event bus.
import { formatBytes, formatShortTime, isHtmlFileName, isImageFile, isTextFile } from "./util.js";
import { getFileByName, writeTextFileToDB } from "./files_db.js";
import { bringToFront, makeWindowDraggable } from "./window_drag.js";
import { renderMarkdown, isMarkdownFileName } from "./markdown.js";
import { emit, on } from "./events.js";

const peekWindow = document.getElementById("peek-window");
const peekHeader = document.getElementById("peek-header");
const peekTitle = document.getElementById("peek-title");
const peekBody = document.getElementById("peek-body");
const peekPre = document.getElementById("peek-content-pre");
const peekEditor = document.getElementById("peek-editor");
const peekImage = document.getElementById("peek-image");
const peekMeta = document.getElementById("peek-meta");
const peekStatus = document.getElementById("peek-status");
const btnPeekRun = document.getElementById("btn-peek-run");
const btnPeekEdit = document.getElementById("btn-peek-edit");
const btnPeekSave = document.getElementById("btn-peek-save");
const btnPeekMd = document.getElementById("btn-peek-md");
const peekMarkdown = document.getElementById("peek-markdown");

const peekState = {
    fileName: null,
    editing: false,
    isText: false,
    isMarkdown: false,
    showSource: false,
    objectUrl: null
};

const noop = () => {};
let hooks = { onChange: noop, onError: noop, onRun: async () => {} };

export const getPeekFileName = () => peekState.fileName;
export const isPeekOpen = () => !peekWindow.classList.contains("hidden");
export const bringPeekToFront = () => bringToFront(peekWindow);
// Window and body elements, for the page-level Ctrl+A handling of floating windows.
export const getPeekElements = () => ({ winEl: peekWindow, bodyEl: peekBody });

// Called after the open file was renamed on disk, so the window keeps following it.
export function renamePeekFile(from, to) {
    if (peekState.fileName === from) peekState.fileName = to;
}

// Live-updates the view for append-only files (stage.log) unless the user is editing.
export function showLiveText(fileName, text) {
    if (peekState.fileName !== fileName || !isPeekOpen() || peekState.editing) return;
    const follow = peekBody.scrollHeight - peekBody.scrollTop - peekBody.clientHeight < 24;
    const keepTop = peekBody.scrollTop;
    peekPre.textContent = text;
    peekBody.scrollTop = follow ? peekBody.scrollHeight : keepTop;
}

function clearPeekObjectUrl() {
    if (peekState.objectUrl) {
        URL.revokeObjectURL(peekState.objectUrl);
        peekState.objectUrl = null;
    }
}

export async function openFilePeek(name, { edit = false } = {}) {
    try {
        const rec = await getFileByName(name);
        if (!rec) {
            hooks.onError(`File "${name}" not found.`);
            return;
        }
        clearPeekObjectUrl();
        // Refreshing the same file (e.g. after a workspace sync) keeps the reader's scroll position.
        const keepTop = peekState.fileName === rec.name && isPeekOpen() ? peekBody.scrollTop : 0;
        peekState.fileName = rec.name;
        peekState.editing = false;
        peekState.isText = isTextFile(rec) || rec.size === 0 || edit;

        peekTitle.textContent = rec.name;
        peekMeta.textContent = `${formatBytes(rec.size)} · ${rec.type}`;
        peekStatus.textContent = "";

        peekPre.classList.add("hidden");
        peekMarkdown.classList.add("hidden");
        peekEditor.classList.add("hidden");
        peekImage.classList.add("hidden");
        btnPeekEdit.classList.add("hidden");
        btnPeekSave.classList.add("hidden");
        btnPeekMd.classList.add("hidden");
        btnPeekRun.classList.toggle("hidden", !isHtmlFileName(rec.name));

        if (isImageFile(rec) && !edit) {
            peekState.objectUrl = URL.createObjectURL(rec.blob);
            peekImage.src = peekState.objectUrl;
            peekImage.classList.remove("hidden");
        } else if (peekState.isText) {
            const txt = await rec.blob.text();
            peekPre.textContent = txt;
            peekEditor.value = txt;
            peekState.isMarkdown = isMarkdownFileName(rec.name);
            peekState.showSource = false;
            if (edit) {
                peekState.editing = true;
                peekEditor.classList.remove("hidden");
                btnPeekSave.classList.remove("hidden");
                btnPeekEdit.textContent = "View";
                btnPeekEdit.classList.remove("hidden");
                peekStatus.textContent = "Paste text and Save (Ctrl+S)";
            } else {
                showPeekTextView();
                btnPeekEdit.textContent = "Edit";
                btnPeekEdit.classList.remove("hidden");
            }
            btnPeekMd.classList.toggle("hidden", !peekState.isMarkdown);
            btnPeekMd.textContent = "Source";
        } else {
            peekPre.textContent = `[Binary file: ${rec.name}, ${formatBytes(rec.size)}, ${rec.type}]`;
            peekPre.classList.remove("hidden");
        }

        peekWindow.classList.remove("hidden");
        bringToFront(peekWindow);
        peekBody.scrollTop = keepTop;
        if (peekState.editing) setTimeout(() => peekEditor.focus(), 20);
        hooks.onChange();
    } catch (err) {
        hooks.onError(`Failed to open "${name}": ${err.message}`);
    }
}

// Shows the read-only text view: rendered Markdown for .md files unless Source is toggled on.
function showPeekTextView() {
    const rendered = peekState.isMarkdown && !peekState.showSource;
    if (rendered) peekMarkdown.innerHTML = renderMarkdown(peekEditor.value);
    peekMarkdown.classList.toggle("hidden", !rendered);
    peekPre.classList.toggle("hidden", rendered);
    peekPre.textContent = peekEditor.value;
}

export function closeFilePeek() {
    clearPeekObjectUrl();
    peekState.fileName = null;
    peekState.editing = false;
    peekState.isMarkdown = false;
    peekState.showSource = false;
    peekMarkdown.innerHTML = "";
    peekPre.textContent = "";
    peekEditor.value = "";
    peekWindow.classList.add("hidden");
    hooks.onChange();
}

/**
 * Wires the peek window's buttons and dragging.
 * @param {object} h
 * @param {() => void} h.onChange        peek opened/closed (e.g. refresh the explorer)
 * @param {(msg: string) => void} h.onError       show an error to the user
 * @param {(file: string) => Promise<void>} h.onRun  run an .html file in the Stage
 */
export function initFilePeek(h) {
    hooks = { ...hooks, ...h };
    on("files:changed", ({ names, source } = {}) => {
        if (source !== "peek" && isPeekOpen() && peekState.fileName &&
            (!names || names.includes(peekState.fileName))) {
            peekStatus.textContent = "File changed; reload to view.";
        }
    });

    btnPeekRun.addEventListener("click", async () => {
        if (!peekState.fileName) return;
        if (peekState.editing) {
            try {
                await writeTextFileToDB(peekState.fileName, peekEditor.value);
                peekPre.textContent = peekEditor.value;
                peekStatus.textContent = "Saved";
                await emit("files:changed", { names: [peekState.fileName], source: "peek" });
            } catch (err) {
                peekStatus.textContent = `Save failed: ${err.message}`;
                return;
            }
        }
        try { await hooks.onRun(peekState.fileName); }
        catch (err) { hooks.onError(`Run failed: ${err.message}`); }
    });

    btnPeekEdit.addEventListener("click", () => {
        if (!peekState.isText) return;
        peekState.editing = !peekState.editing;
        peekEditor.classList.toggle("hidden", !peekState.editing);
        btnPeekSave.classList.toggle("hidden", !peekState.editing);
        btnPeekEdit.textContent = peekState.editing ? "View" : "Edit";
        if (peekState.editing) {
            peekPre.classList.add("hidden");
            peekMarkdown.classList.add("hidden");
            peekEditor.focus();
        } else {
            showPeekTextView();
        }
    });

    btnPeekMd.addEventListener("click", () => {
        peekState.showSource = !peekState.showSource;
        btnPeekMd.textContent = peekState.showSource ? "Rendered" : "Source";
        showPeekTextView();
    });

    btnPeekSave.addEventListener("click", async () => {
        if (!peekState.fileName) return;
        try {
            await writeTextFileToDB(peekState.fileName, peekEditor.value);
            peekPre.textContent = peekEditor.value;
            peekStatus.textContent = `Saved ${formatShortTime(Date.now())}`;
            await emit("files:changed", { names: [peekState.fileName], source: "peek" });
        } catch (err) {
            peekStatus.textContent = `Error: ${err.message}`;
        }
    });

    peekEditor.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
            e.preventDefault();
            btnPeekSave.click();
        }
    });

    document.getElementById("btn-peek-reload").addEventListener("click", () => {
        if (peekState.fileName) openFilePeek(peekState.fileName);
    });

    document.getElementById("btn-peek-close").addEventListener("click", closeFilePeek);

    makeWindowDraggable(peekWindow, peekHeader);
}
