// files_db.js
// Workspace file operations over the middleman HTTP API.

import { apiJson, apiUrl } from "./api.js";
import { log } from "./logger.js";

export async function getAllFiles() {
    const data = await apiJson("/api/files");
    return Array.isArray(data.files) ? data.files : [];
}

export async function getAllDirectories() {
    const data = await apiJson("/api/files/directories");
    return Array.isArray(data.directories) ? data.directories : [];
}

// EventSource reconnects automatically after errors, so this only needs to be opened once.
export function watchWorkspaceFiles(onChange) {
    const source = new EventSource(apiUrl("/api/files/events"));
    source.addEventListener("files", () => onChange());
    return source;
}

// Resolves to null for a missing file, or with `required` throws the server's error, which names the closest existing files.
export async function getFileByName(name, { required = false } = {}) {
    const res = await fetch(apiUrl(`/api/files/raw?name=${encodeURIComponent(name)}`));
    if (res.status === 404) {
        if (!required) return null;
        const data = await res.json().catch(() => null);
        throw new Error(data?.error || `File '${name}' not found.`);
    }
    if (!res.ok) {
        const msg = await res.text().catch(() => res.statusText);
        throw new Error(`Failed reading "${name}": ${msg}`);
    }
    const blob = await res.blob();
    return {
        name,
        size: blob.size,
        type: res.headers.get("Content-Type") || blob.type || "application/octet-stream",
        blob
    };
}

export async function readFileSliceFromDB(name, offset = 0, maxChars = 24000, startLine = null, endLine = null) {
    const params = new URLSearchParams({ name: String(name) });
    if (Number.isInteger(startLine) || Number.isInteger(endLine)) {
        if (Number.isInteger(startLine)) params.set("start_line", String(startLine));
        if (Number.isInteger(endLine)) params.set("end_line", String(endLine));
        if (Number.isFinite(Number(maxChars))) params.set("max_chars", String(maxChars));
    } else {
        params.set("offset", String(Math.max(0, Number(offset) || 0)));
        params.set("max_chars", String(Math.max(100, Number(maxChars) || 24000)));
    }
    return await apiJson(`/api/files/read?${params.toString()}`);
}

export async function saveFileToDB(file) {
    const record = await apiJson(`/api/files/upload?name=${encodeURIComponent(file.name)}`, {
        method: "POST",
        headers: { "Content-Type": file.type || "application/octet-stream" },
        body: file
    });
    log.storage.debug("Uploaded file", record.name, record.size);
    return record;
}

export async function writeTextFileToDB(name, content, type) {
    const record = await apiJson("/api/files/write", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, content, type })
    });
    log.storage.debug("Wrote text file", record.name, record.size);
    return record;
}

export async function createDirectoryInDB(name) {
    return await apiJson("/api/files/mkdir", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name })
    });
}

export async function patchFileInDB(name, find, replace, replaceAll = false) {
    return await apiJson("/api/files/patch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, find, replace, replace_all: Boolean(replaceAll) })
    });
}

export async function sedFileInDB(name, ops, dryRun = true) {
    return await apiJson("/api/files/sed", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, ops, dry_run: Boolean(dryRun) })
    });
}

export async function appendFileInDB(name, content) {
    return await apiJson("/api/files/append", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, content })
    });
}

export async function renameFileInDB(oldName, newName) {
    return await apiJson("/api/files/rename", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ old_name: oldName, new_name: newName })
    });
}

export async function deleteFileFromDB(name) {
    return await apiJson("/api/files/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name })
    });
}

export async function backupFileInDB(name, label = "") {
    return await apiJson("/api/files/backup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, label })
    });
}
