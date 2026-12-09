// api.js
// Middleman HTTP API base URL and JSON client.

export function getApiBase() {
    if (location.protocol === "http:" || location.protocol === "https:") {
        return location.origin;
    }
    return "http://127.0.0.1:8080";
}

export function apiUrl(path) {
    return `${getApiBase()}${path.startsWith("/") ? path : "/" + path}`;
}

export async function apiJson(path, options = {}) {
    const headers = { "X-RADo-Client": "1", ...(options.headers || {}) };
    const res = await fetch(apiUrl(path), { ...options, headers });
    const text = await res.text();
    let data = {};
    try {
        data = text ? JSON.parse(text) : {};
    } catch {
        data = { error: text || `HTTP ${res.status}` };
    }
    if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status} ${res.statusText}`);
    }
    return data;
}
