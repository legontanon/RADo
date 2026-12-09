// In-flight generation state shared by the agent loop, session actions and the chat view.
// streamingSessions: sessionId -> { content, reasoning, ui } for the turn currently streaming.
// runningSessions: sessions inside runAgentLoop (including delegated chats).
// generationNotices: sessionId -> last abort/error notice, re-shown when the chat is re-rendered.
export const streamingSessions = new Map();
export const runningSessions = new Set();
export const generationNotices = new Map();
