// Right-hand workspace explorer: chats, files and windows tree, plus the file-list sync that feeds it.
// App-level actions (chat management, errors, uploads, settings) come in through initExplorer hooks.
import { KEYS, readJsonStorage, writeJsonStorage } from "./storage.js";
import { log } from "./logger.js";
import { formatBytes, formatShortTime, isHtmlFileName } from "./util.js";
import { getApiBase } from "./api.js";
import { getAllFiles, getAllDirectories, createDirectoryInDB, writeTextFileToDB, renameFileInDB, deleteFileFromDB } from "./files_db.js";
import { state } from "./state.js";
import { runningSessions } from "./run_state.js";
import { openFilePeek, closeFilePeek, getPeekFileName, isPeekOpen, bringPeekToFront, renamePeekFile } from "./file_peek.js";
import { on } from "./events.js";
import * as stageTools from "./tools/window.js";

const explorerSidebar = document.getElementById("explorer-sidebar");
const explorerBody = document.getElementById("explorer-body");
const btnExplorer = document.getElementById("btn-explorer");

let treeCollapse = readJsonStorage(KEYS.treeCollapse, {});
if (!treeCollapse || typeof treeCollapse !== "object") treeCollapse = {};
let creatingNewFile = false;
let creatingNewDirectory = false;
let showDotFiles = readJsonStorage(KEYS.explorerDotFiles, false) === true;
let cachedDirectories = [];

const noop = () => {};
let hooks = {
    chats: { create: noop, switchTo: noop, duplicate: noop, exportJson: noop, exportLlama: noop, importLlama: noop, rename: noop, remove: noop },
    onError: noop,
    onUploadRequest: noop,
    insertIntoPrompt: noop,
    openSettings: noop,
    isSettingsOpen: () => false,
    onFilesSynced: noop
};

export function startNewEmptyFileFlow() {
    setExplorerOpen(true);
    treeCollapse["root:files"] = false;
    writeJsonStorage(KEYS.treeCollapse, treeCollapse);
    creatingNewDirectory = false;
    creatingNewFile = true;
    renderExplorerTree();
}

function startNewDirectoryFlow() {
    setExplorerOpen(true);
    treeCollapse["root:files"] = false;
    writeJsonStorage(KEYS.treeCollapse, treeCollapse);
    creatingNewFile = false;
    creatingNewDirectory = true;
    renderExplorerTree();
}

function isCollapsed(key) {
    return Boolean(treeCollapse[key]);
}

function toggleCollapse(key) {
    treeCollapse[key] = !treeCollapse[key];
    writeJsonStorage(KEYS.treeCollapse, treeCollapse);
    renderExplorerTree();
}

function setExplorerOpen(open) {
    explorerSidebar.classList.toggle("hidden", !open);
    btnExplorer.classList.toggle("active-toggle", open);
    localStorage.setItem(KEYS.explorerOpen, open ? "1" : "0");
}

function promptInlineRename(rowEl, currentVal, onCommit) {
    const input = document.createElement("input");
    input.type = "text";
    input.value = currentVal;
    input.style.cssText = "width:100%;font-size:12px;padding:2px 5px;";
    rowEl.innerHTML = "";
    rowEl.appendChild(input);
    input.focus();
    input.select();

    let done = false;
    const finish = async (save) => {
        if (done) return;
        done = true;
        const next = input.value.trim();
        if (save && next && next !== currentVal) await onCommit(next);
        else renderExplorerTree();
    };
    input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") finish(true);
        else if (e.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
}

function buildFileHierarchy(files, directories) {
    const root = { folders: new Map(), files: [] };
    for (const dir of directories) {
        const parts = dir.split("/");
        let node = root;
        for (const part of parts) {
            if (!node.folders.has(part)) node.folders.set(part, { folders: new Map(), files: [] });
            node = node.folders.get(part);
        }
    }
    for (const f of files) {
        const parts = f.name.split("/");
        let node = root;
        for (let i = 0; i < parts.length - 1; i++) {
            const seg = parts[i];
            if (!node.folders.has(seg)) node.folders.set(seg, { folders: new Map(), files: [] });
            node = node.folders.get(seg);
        }
        node.files.push({ ...f, leaf: parts[parts.length - 1] });
    }
    return root;
}

function isDotPath(path) {
    return path.split("/").some((part) => part.startsWith("."));
}

export function renderExplorerTree() {
    const keepTop = explorerBody.scrollTop;
    renderExplorerTreeContents();
    explorerBody.scrollTop = keepTop;
}

function renderExplorerTreeContents() {
    explorerBody.innerHTML = "";

    // --- CHATS BRANCH ---
    const chatsSec = document.createElement("div");
    chatsSec.className = "tree-section";
    const chatsHead = document.createElement("div");
    chatsHead.className = "tree-section-head";
    chatsHead.innerHTML = `<span class="left"><span>${isCollapsed("root:chats") ? "▸" : "▾"}</span><span>Chats (${state.sessions.length})</span></span>`;
    const btnAddChat = document.createElement("button");
    btnAddChat.className = "tiny";
    btnAddChat.textContent = "+";
    btnAddChat.title = "New Chat";
    btnAddChat.onclick = (e) => { e.stopPropagation(); hooks.chats.create(); };
    const btnImportChat = document.createElement("button");
    btnImportChat.className = "tiny";
    btnImportChat.textContent = "⇡";
    btnImportChat.title = "Import chats from a llama.cpp web UI export";
    btnImportChat.onclick = (e) => { e.stopPropagation(); hooks.chats.importLlama(); };
    const headActs = document.createElement("span");
    headActs.style.display = "flex";
    headActs.style.gap = "4px";
    headActs.append(btnImportChat, btnAddChat);
    chatsHead.appendChild(headActs);
    chatsHead.onclick = () => toggleCollapse("root:chats");
    chatsSec.appendChild(chatsHead);

    if (!isCollapsed("root:chats")) {
        const body = document.createElement("div");
        body.className = "tree-section-body";

        const byId = new Map(state.sessions.map((s) => [s.id, s]));
        const childrenMap = new Map();
        const roots = [];
        for (const s of state.sessions) {
            if (s.parentId && byId.has(s.parentId) && s.parentId !== s.id) {
                if (!childrenMap.has(s.parentId)) childrenMap.set(s.parentId, []);
                childrenMap.get(s.parentId).push(s);
            } else {
                roots.push(s);
            }
        }

        const renderChatNode = (s, depth) => {
            const kids = childrenMap.get(s.id) || [];
            const cKey = `chat:${s.id}`;
            const row = document.createElement("div");
            row.className = `tree-row${s.id === state.activeSessionId ? " active" : ""}`;
            row.style.paddingLeft = `${6 + depth * 12}px`;

            const lbl = document.createElement("div");
            lbl.className = "tree-label";
            if (kids.length) {
                const twist = document.createElement("span");
                twist.textContent = isCollapsed(cKey) ? "▸" : "▾";
                twist.onclick = (e) => { e.stopPropagation(); toggleCollapse(cKey); };
                lbl.appendChild(twist);
            }
            if (s.parentId) {
                const b = document.createElement("span");
                b.className = "badge";
                b.textContent = "sub";
                lbl.appendChild(b);
            }
            const titleSpan = document.createElement("span");
            titleSpan.textContent = s.title || "Untitled";
            titleSpan.title = `${s.title} (${s.messages.length} msgs, ${formatShortTime(s.updatedAt)})`;
            lbl.appendChild(titleSpan);
            if (runningSessions.has(s.id)) {
                const badge = document.createElement("span");
                badge.className = "badge";
                badge.textContent = "running";
                lbl.appendChild(badge);
            }

            const acts = document.createElement("div");
            acts.className = "tree-actions";

            const bRen = document.createElement("button");
            bRen.className = "tiny";
            bRen.textContent = "Ren";
            bRen.onclick = (e) => {
                e.stopPropagation();
                promptInlineRename(row, s.title || "", (next) => {
                    hooks.chats.rename(s, next);
                    renderExplorerTree();
                });
            };

            const bDup = document.createElement("button");
            bDup.className = "tiny";
            bDup.textContent = "Dup";
            bDup.onclick = (e) => { e.stopPropagation(); hooks.chats.duplicate(s); };

            const bExp = document.createElement("button");
            bExp.className = "tiny";
            bExp.textContent = "↓";
            bExp.title = "Export JSON";
            bExp.onclick = (e) => { e.stopPropagation(); hooks.chats.exportJson(s); };

            const bLlama = document.createElement("button");
            bLlama.className = "tiny";
            bLlama.textContent = "🦙";
            bLlama.title = "Export in llama.cpp web UI format";
            bLlama.onclick = (e) => { e.stopPropagation(); hooks.chats.exportLlama(s); };

            const bDel = document.createElement("button");
            bDel.className = "tiny danger";
            bDel.textContent = "×";
            bDel.onclick = (e) => { e.stopPropagation(); hooks.chats.remove(s.id); };

            acts.append(bRen, bDup, bExp, bLlama, bDel);
            row.append(lbl, acts);
            row.onclick = () => hooks.chats.switchTo(s.id);
            body.appendChild(row);

            if (kids.length && !isCollapsed(cKey)) {
                kids.forEach((k) => renderChatNode(k, depth + 1));
            }
        };

        roots.forEach((r) => renderChatNode(r, 0));
        chatsSec.appendChild(body);
    }
    explorerBody.appendChild(chatsSec);

    // --- FILES BRANCH ---
    const filesSec = document.createElement("div");
    filesSec.className = "tree-section";
    const filesHead = document.createElement("div");
    filesHead.className = "tree-section-head";
    const visibleFiles = showDotFiles ? state.cachedFiles : state.cachedFiles.filter((file) => !isDotPath(file.name));
    const visibleDirectories = showDotFiles ? cachedDirectories : cachedDirectories.filter((dir) => !isDotPath(dir));
    filesHead.innerHTML = `<span class="left"><span>${isCollapsed("root:files") ? "▸" : "▾"}</span><span>Files (${visibleFiles.length})</span></span>`;
    const filesHeadActs = document.createElement("div");
    filesHeadActs.style.cssText = "display:flex;gap:4px;";
    const btnNewFile = document.createElement("button");
    btnNewFile.className = "tiny primary";
    btnNewFile.textContent = "+ New";
    btnNewFile.title = "Create empty text file to paste into";
    btnNewFile.onclick = (e) => { e.stopPropagation(); startNewEmptyFileFlow(); };
    const btnNewDir = document.createElement("button");
    btnNewDir.className = "tiny";
    btnNewDir.textContent = "+ Dir";
    btnNewDir.title = "Create a workspace directory";
    btnNewDir.onclick = (e) => { e.stopPropagation(); startNewDirectoryFlow(); };
    const btnUp = document.createElement("button");
    btnUp.className = "tiny";
    btnUp.textContent = "↑";
    btnUp.title = "Upload Files";
    btnUp.onclick = (e) => { e.stopPropagation(); hooks.onUploadRequest(); };
    const btnDotFiles = document.createElement("button");
    btnDotFiles.className = `tiny${showDotFiles ? " active-toggle" : ""}`;
    btnDotFiles.textContent = showDotFiles ? "Hide dot-files" : "Show dot-files";
    btnDotFiles.title = showDotFiles ? "Hide dot-files in the workspace explorer" : "Show dot-files in the workspace explorer";
    btnDotFiles.onclick = (e) => {
        e.stopPropagation();
        showDotFiles = !showDotFiles;
        writeJsonStorage(KEYS.explorerDotFiles, showDotFiles);
        renderExplorerTree();
    };
    filesHeadActs.append(btnNewFile, btnNewDir, btnUp, btnDotFiles);
    filesHead.appendChild(filesHeadActs);
    filesHead.onclick = () => toggleCollapse("root:files");
    filesSec.appendChild(filesHead);

    if (!isCollapsed("root:files")) {
        const body = document.createElement("div");
        body.className = "tree-section-body";

        if (creatingNewFile) {
            const newRow = document.createElement("div");
            newRow.className = "tree-row";
            newRow.style.cursor = "default";
            const nameInput = document.createElement("input");
            nameInput.type = "text";
            nameInput.placeholder = "filename.txt";
            nameInput.style.cssText = "flex:1;min-width:0;font-size:12px;padding:3px 6px;";

            const commitCreate = async () => {
                const fname = nameInput.value.trim();
                if (!fname) {
                    creatingNewFile = false;
                    renderExplorerTree();
                    return;
                }
                creatingNewFile = false;
                try {
                    const rec = await writeTextFileToDB(fname, "");
                    await syncAllFileViews();
                    await openFilePeek(rec.name, { edit: true });
                } catch (err) {
                    hooks.onError(`Create file failed: ${err.message}`);
                    renderExplorerTree();
                }
            };

            const btnOk = document.createElement("button");
            btnOk.className = "tiny primary";
            btnOk.textContent = "✓";
            btnOk.onclick = (e) => { e.stopPropagation(); commitCreate(); };

            const btnCancel = document.createElement("button");
            btnCancel.className = "tiny";
            btnCancel.textContent = "×";
            btnCancel.onclick = (e) => { e.stopPropagation(); creatingNewFile = false; renderExplorerTree(); };

            nameInput.addEventListener("keydown", (e) => {
                if (e.key === "Enter") { e.preventDefault(); commitCreate(); }
                else if (e.key === "Escape") { creatingNewFile = false; renderExplorerTree(); }
            });

            newRow.append(nameInput, btnOk, btnCancel);
            body.appendChild(newRow);
            setTimeout(() => nameInput.focus(), 10);
        }

        if (creatingNewDirectory) {
            const newRow = document.createElement("div");
            newRow.className = "tree-row";
            newRow.style.cursor = "default";
            const nameInput = document.createElement("input");
            nameInput.type = "text";
            nameInput.placeholder = "directory name";
            nameInput.style.cssText = "flex:1;min-width:0;font-size:12px;padding:3px 6px;";

            const commitCreate = async () => {
                const name = nameInput.value.trim();
                if (!name) {
                    creatingNewDirectory = false;
                    renderExplorerTree();
                    return;
                }
                creatingNewDirectory = false;
                try {
                    await createDirectoryInDB(name);
                    await syncAllFileViews();
                } catch (err) {
                    hooks.onError(`Create directory failed: ${err.message}`);
                    renderExplorerTree();
                }
            };

            const btnOk = document.createElement("button");
            btnOk.className = "tiny primary";
            btnOk.textContent = "✓";
            btnOk.onclick = (e) => { e.stopPropagation(); commitCreate(); };

            const btnCancel = document.createElement("button");
            btnCancel.className = "tiny";
            btnCancel.textContent = "×";
            btnCancel.onclick = (e) => { e.stopPropagation(); creatingNewDirectory = false; renderExplorerTree(); };

            nameInput.addEventListener("keydown", (e) => {
                if (e.key === "Enter") { e.preventDefault(); commitCreate(); }
                else if (e.key === "Escape") { creatingNewDirectory = false; renderExplorerTree(); }
            });

            newRow.append(nameInput, btnOk, btnCancel);
            body.appendChild(newRow);
            setTimeout(() => nameInput.focus(), 10);
        }

        if (state.middlemanOffline) {
            const off = document.createElement("div");
            off.className = "offline-banner";
            off.innerHTML = `<span>Middleman offline at <code>${getApiBase()}</code></span>`;
            const btnRetry = document.createElement("button");
            btnRetry.className = "tiny";
            btnRetry.textContent = "Retry Connection";
            btnRetry.onclick = () => syncAllFileViews();
            off.appendChild(btnRetry);
            body.appendChild(off);
        } else if (!visibleFiles.length && !visibleDirectories.length) {
            const empty = document.createElement("div");
            empty.style.cssText = "padding:6px;font-size:11.5px;color:var(--muted);";
            empty.textContent = showDotFiles ? "No files or directories in workspace yet." : "No visible files or directories. Show dot-files to reveal hidden items.";
            body.appendChild(empty);
        } else {
            const tree = buildFileHierarchy(visibleFiles, visibleDirectories);
            const renderDir = (node, prefix, depth) => {
                const folders = Array.from(node.folders.keys()).sort();
                for (const fname of folders) {
                    const fPath = prefix ? `${prefix}/${fname}` : fname;
                    const cKey = `dir:${fPath}`;
                    const row = document.createElement("div");
                    row.className = "tree-row";
                    row.style.paddingLeft = `${6 + depth * 12}px`;
                    row.innerHTML = `<div class="tree-label"><span>${isCollapsed(cKey) ? "▸" : "▾"}</span><span>📁 ${fname}</span></div>`;
                    row.onclick = () => toggleCollapse(cKey);
                    body.appendChild(row);
                    if (!isCollapsed(cKey)) renderDir(node.folders.get(fname), fPath, depth + 1);
                }

                const sortedFiles = [...node.files].sort((a, b) => a.leaf.localeCompare(b.leaf));
                for (const f of sortedFiles) {
                    const row = document.createElement("div");
                    row.className = `tree-row${getPeekFileName() === f.name && isPeekOpen() ? " active" : ""}`;
                    row.style.paddingLeft = `${6 + depth * 12}px`;

                    const lbl = document.createElement("div");
                    lbl.className = "tree-label";
                    lbl.title = `${f.name} (${formatBytes(f.size)})`;
                    lbl.textContent = f.leaf;

                    const acts = document.createElement("div");
                    acts.className = "tree-actions";

                    if (isHtmlFileName(f.name)) {
                        const bRun = document.createElement("button");
                        bRun.className = "tiny primary";
                        bRun.textContent = "▶";
                        bRun.title = "Run in Stage";
                        bRun.onclick = async (e) => {
                            e.stopPropagation();
                            try { await stageTools.renderStage({ file: f.name, title: f.name }); }
                            catch (err) { hooks.onError(err.message); }
                        };
                        acts.appendChild(bRun);
                    }

                    const bIns = document.createElement("button");
                    bIns.className = "tiny";
                    bIns.textContent = "Ins";
                    bIns.title = "Insert filename into prompt";
                    bIns.onclick = (e) => {
                        e.stopPropagation();
                        hooks.insertIntoPrompt(f.name);
                    };

                    const bRen = document.createElement("button");
                    bRen.className = "tiny";
                    bRen.textContent = "Ren";
                    bRen.onclick = (e) => {
                        e.stopPropagation();
                        promptInlineRename(row, f.name, async (next) => {
                            try {
                                await renameFileInDB(f.name, next);
                                renamePeekFile(f.name, next);
                                await syncAllFileViews();
                            } catch (err) {
                                hooks.onError(`Rename failed: ${err.message}`);
                                renderExplorerTree();
                            }
                        });
                    };

                    const bDel = document.createElement("button");
                    bDel.className = "tiny danger";
                    bDel.textContent = "×";
                    bDel.onclick = async (e) => {
                        e.stopPropagation();
                        try {
                            await deleteFileFromDB(f.name);
                            if (getPeekFileName() === f.name) closeFilePeek();
                            await syncAllFileViews();
                        } catch (err) {
                            hooks.onError(`Delete failed: ${err.message}`);
                        }
                    };

                    acts.append(bIns, bRen, bDel);
                    row.append(lbl, acts);
                    row.onclick = () => openFilePeek(f.name);
                    body.appendChild(row);
                }
            };
            renderDir(tree, "", 0);
        }
        filesSec.appendChild(body);
    }
    explorerBody.appendChild(filesSec);

    // --- WINDOWS BRANCH ---
    const winSec = document.createElement("div");
    winSec.className = "tree-section";
    const winHead = document.createElement("div");
    winHead.className = "tree-section-head";
    winHead.innerHTML = `<span class="left"><span>${isCollapsed("root:windows") ? "▸" : "▾"}</span><span>Windows</span></span>`;
    winHead.onclick = () => toggleCollapse("root:windows");
    winSec.appendChild(winHead);

    if (!isCollapsed("root:windows")) {
        const body = document.createElement("div");
        body.className = "tree-section-body";

        const stageOpen = stageTools.isStageOpen();
        const sRow = document.createElement("div");
        sRow.className = "tree-row";
        sRow.innerHTML = `<div class="tree-label"><span class="dot${stageOpen ? " live" : ""}"></span><span>Stage${stageOpen ? `: ${stageTools.getStageTitle()}` : ""}</span></div>`;
        const sActs = document.createElement("div");
        sActs.className = "tree-actions";
        const bLog = document.createElement("button");
        bLog.className = "tiny";
        bLog.textContent = "Log";
        bLog.onclick = async (e) => { e.stopPropagation(); await stageTools.flushStageLog(); openFilePeek(stageTools.STAGE_LOG_FILE); };
        sActs.appendChild(bLog);
        if (stageOpen) {
            const bClose = document.createElement("button");
            bClose.className = "tiny danger";
            bClose.textContent = "×";
            bClose.onclick = (e) => { e.stopPropagation(); stageTools.closeStage(); };
            sActs.appendChild(bClose);
        }
        sRow.appendChild(sActs);
        sRow.onclick = () => {
            if (stageOpen) stageTools.bringStageToFront();
            else stageTools.showStageWindow();
        };
        body.appendChild(sRow);

        const peekOpen = isPeekOpen();
        const pRow = document.createElement("div");
        pRow.className = "tree-row";
        pRow.innerHTML = `<div class="tree-label"><span class="dot${peekOpen ? " live" : ""}"></span><span>File Peek${peekOpen && getPeekFileName() ? `: ${getPeekFileName()}` : ""}</span></div>`;
        if (peekOpen) {
            const bClose = document.createElement("button");
            bClose.className = "tiny danger";
            bClose.textContent = "×";
            bClose.onclick = (e) => { e.stopPropagation(); closeFilePeek(); };
            pRow.appendChild(bClose);
        }
        pRow.onclick = () => { if (peekOpen) bringPeekToFront(); };
        body.appendChild(pRow);

        const cfgOpen = hooks.isSettingsOpen();
        const cRow = document.createElement("div");
        cRow.className = "tree-row";
        cRow.innerHTML = `<div class="tree-label"><span class="dot${cfgOpen ? " live" : ""}"></span><span>Storage &amp; Settings</span></div>`;
        cRow.onclick = () => hooks.openSettings();
        body.appendChild(cRow);

        winSec.appendChild(body);
    }
    explorerBody.appendChild(winSec);
}

// Reloads the workspace file list, then refreshes the explorer and any other file view (via onFilesSynced).
export async function syncAllFileViews() {
    try {
        [state.cachedFiles, cachedDirectories] = await Promise.all([getAllFiles(), getAllDirectories()]);
        state.middlemanOffline = false;
    } catch (err) {
        state.middlemanOffline = true;
        log.storage.warn("Middleman unreachable:", err.message);
    }
    renderExplorerTree();
    hooks.onFilesSynced();
}

/**
 * Restores the open/closed preference and wires the explorer's own header buttons.
 * @param {object} h
 * @param {{create, switchTo, duplicate, exportJson, exportLlama, importLlama, rename, remove}} h.chats  chat session actions
 * @param {(msg: string) => void} h.onError          show an error to the user
 * @param {() => void} h.onUploadRequest             open the file picker
 * @param {(text: string) => void} h.insertIntoPrompt  append text to the chat prompt
 * @param {() => void} h.openSettings
 * @param {() => boolean} h.isSettingsOpen
 * @param {() => void} h.onFilesSynced               file list reloaded
 */
export function initExplorer(h) {
    hooks = { ...hooks, ...h };

    on("files:changed", syncAllFileViews);
    on("chats:changed", renderExplorerTree);
    setExplorerOpen(localStorage.getItem(KEYS.explorerOpen) !== "0");
    btnExplorer.addEventListener("click", () => setExplorerOpen(explorerSidebar.classList.contains("hidden")));
    document.getElementById("btn-close-explorer").addEventListener("click", () => setExplorerOpen(false));
    document.getElementById("btn-refresh-files").addEventListener("click", () => syncAllFileViews());
}
