// Thin wrappers over the server-side chat API (/api/chats/*). No UI imports, so any module can use it.
import { apiJson } from "./api.js";
import { generateId } from "./util.js";

// Identifies this page to the server; a reload gets a new id, which is how the server tells that a tool call was cut off.
export const clientId = generateId("c");

const post = (path, body) => apiJson(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
});

export const getChatsSnapshot = () => apiJson("/api/chats");
export const getChat = (id) => apiJson(`/api/chats/get?id=${encodeURIComponent(id)}`);
export const saveChat = (session) => post("/api/chats/save", { session });
export const deleteChat = (id) => post("/api/chats/delete", { id });
export const importChats = (sessions) => post("/api/chats/import", { sessions });
export const sendChat = (payload) => post("/api/chats/send", payload);
export const stopChat = (session) => post("/api/chats/stop", { session });
export const postToolResult = (callId, result) => post("/api/chats/tool-result", { call_id: callId, client: clientId, result });
export const chatEventsUrl = (after) => `/api/chats/events?client=${encodeURIComponent(clientId)}&after=${after}`;
