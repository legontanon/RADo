// Chat transcript rendering: message cards, the streaming card, system notices and chat filters.
// Session-level actions (fork, duplicate, delete, compact, undo) come in through initChatView.
import { KEYS, readJsonStorage, writeJsonStorage } from "./storage.js";
import { getActiveSession, saveSessions } from "./state.js";
import { renderMarkdown } from "./markdown.js";
import { streamingSessions, generationNotices } from "./run_state.js";

const chatArea = document.getElementById("chat-area");
const chatFilter = document.getElementById("chat-filter");
const newOutputTag = document.getElementById("new-output-tag");

// Card kinds hidden for every session. Per-message hiding lives on msg._hidden.
const hiddenKinds = new Set(readJsonStorage(KEYS.hiddenKinds, []));

const noop = () => {};
let actions = { fork: noop, duplicate: noop, remove: noop, compact: noop, undo: noop };

export function initChatView(hooks) {
    actions = { ...actions, ...hooks.actions };
    chatFilter.addEventListener("click", (e) => {
        const btn = e.target.closest("button[data-kind]");
        if (btn) toggleKindHidden(btn.dataset.kind);
    });
    syncChatFilterButtons();
    newOutputTag.addEventListener("click", () => scrollChatToBottom());
    chatArea.addEventListener("scroll", () => {
        if (isNearBottom(chatArea)) newOutputTag.classList.add("hidden");
    });
}

export function scrollChatToBottom() {
    chatArea.scrollTop = chatArea.scrollHeight;
    newOutputTag.classList.add("hidden");
}

// True while the whole transcript is being rebuilt; that is not new output.
let rebuilding = false;

// New output arrived while the reader is scrolled up: float a tag that jumps to it.
function flagUnseenOutput() {
    newOutputTag.classList.remove("hidden");
}

function renderEmptyState() {
    chatArea.innerHTML = "";
    const div = document.createElement("div");
    div.className = "empty-state";
    div.innerHTML = `
        <h2>RADo Local Workspace</h2>
        <p>Modular frontend &amp; Python middleman: jailed workspace files, network-isolated JS sandbox (<code>fs</code> RPC), Stage window (<code>show_in_window</code> + <code>stage_eval</code>), web tools, and delegated sub-chats.</p>
        <p>Drop files anywhere or start chatting below.</p>
    `;
    chatArea.appendChild(div);
}

export function appendSystemMessage(text, isError = false, showRecovery = false) {
    if (!isError && hiddenKinds.has("system")) return;
    const empty = chatArea.querySelector(".empty-state");
    if (empty) empty.remove();

    const card = document.createElement("div");
    card.className = `msg-card ${isError ? "error" : "system"}`;

    const head = document.createElement("div");
    head.className = "msg-header";
    const role = document.createElement("span");
    role.className = "msg-role";
    role.textContent = isError ? "Error" : "System";
    head.appendChild(role);
    card.appendChild(head);

    const body = document.createElement("div");
    body.className = "msg-body";
    body.textContent = text;
    card.appendChild(body);

    if (showRecovery) {
        const bar = document.createElement("div");
        bar.className = "error-recovery";
        const btnC = document.createElement("button");
        btnC.className = "tiny primary";
        btnC.textContent = "Compact Context";
        btnC.onclick = () => actions.compact();
        const btnU = document.createElement("button");
        btnU.className = "tiny";
        btnU.textContent = "Undo Last Turn";
        btnU.onclick = () => actions.undo();
        bar.append(btnC, btnU);
        card.appendChild(bar);
    }

    const follow = isNearBottom(chatArea);
    chatArea.appendChild(card);
    if (follow) scrollChatToBottom();
    else if (!rebuilding) flagUnseenOutput();
}

function createMessageActionButtons(msgIndex) {
    const wrap = document.createElement("div");
    wrap.className = "msg-actions";

    const btnFork = document.createElement("button");
    btnFork.className = "tiny";
    btnFork.textContent = "Fork";
    btnFork.title = "Fork a new session up to this message";
    btnFork.onclick = () => actions.fork(msgIndex);

    const btnDup = document.createElement("button");
    btnDup.className = "tiny";
    btnDup.textContent = "Dup";
    btnDup.title = "Duplicate this message";
    btnDup.onclick = () => actions.duplicate(msgIndex);

    const btnHide = document.createElement("button");
    btnHide.className = "tiny";
    btnHide.textContent = "◌";
    btnHide.title = "Hide this message's content in the chat view (kept in history)";
    btnHide.onclick = () => toggleMessageHidden(msgIndex);

    const btnDel = document.createElement("button");
    btnDel.className = "tiny danger";
    btnDel.textContent = "×";
    btnDel.title = "Delete this message";
    btnDel.onclick = () => actions.remove(msgIndex);

    wrap.append(btnHide, btnFork, btnDup, btnDel);
    return wrap;
}

function getMessageKind(msg) {
    const isToolCallMsg = msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    return msg.role === "user" ? "user"
        : msg.role === "tool" ? "tool-result"
        : isToolCallMsg ? "tool-call"
        : "assistant";
}

function toggleMessageHidden(msgIndex) {
    const sess = getActiveSession();
    const msg = sess.messages[msgIndex];
    if (!msg) return;
    if (msg._hidden) delete msg._hidden;
    else msg._hidden = true;
    sess.updatedAt = Date.now();
    saveSessions();
    renderActiveSessionChat();
}

function toggleKindHidden(kind) {
    if (hiddenKinds.has(kind)) hiddenKinds.delete(kind);
    else hiddenKinds.add(kind);
    writeJsonStorage(KEYS.hiddenKinds, [...hiddenKinds]);
    syncChatFilterButtons();
    renderActiveSessionChat();
}

function syncChatFilterButtons() {
    chatFilter.querySelectorAll("button[data-kind]").forEach((btn) => {
        const hidden = hiddenKinds.has(btn.dataset.kind);
        btn.classList.toggle("active-toggle", hidden);
        btn.title = hidden ? `Show ${btn.textContent.toLowerCase()} messages` : `Hide ${btn.textContent.toLowerCase()} messages`;
    });
}

// Appends a message. Live output follows the reader at the bottom, jumps there for the user's own message,
// and otherwise raises the "New output" tag instead of moving the view.
export function renderMessageCard(msg, msgIndex) {
    const follow = isNearBottom(chatArea);
    const before = chatArea.childElementCount;
    const card = buildMessageCard(msg, msgIndex);
    if (rebuilding || chatArea.childElementCount === before) return card; // a hidden kind adds nothing to see
    if (follow || msg.role === "user") scrollChatToBottom();
    else flagUnseenOutput();
    return card;
}

function buildMessageCard(msg, msgIndex) {
    const empty = chatArea.querySelector(".empty-state");
    if (empty) empty.remove();

    const kind = getMessageKind(msg);
    const card = document.createElement("div");
    card.className = `msg-card ${kind}`;
    const isToolCallMsg = kind === "tool-call";
    const roleLabel = msg.role === "user" ? "You"
        : msg.role === "tool" ? `Tool Result (${msg._toolName || msg.tool_call_id || "tool"})`
        : isToolCallMsg ? "RADo · Tool Call"
        : "RADo";
    const hidden = Boolean(msg._hidden);
    // An assistant message carries reasoning and text next to its tool calls; each has its own filter,
    // so hiding the "tool-call" or "assistant" kind must not take the other parts with it.
    const kindHidden = hiddenKinds.has(kind);
    if (kindHidden && msg.role !== "assistant") return card;

    const appendHeader = (target, label, withActions = true) => {
        const head = document.createElement("div");
        head.className = "msg-header";
        const role = document.createElement("span");
        role.className = "msg-role";
        role.textContent = label;
        head.appendChild(role);
        if (withActions && Number.isInteger(msgIndex)) {
            head.appendChild(createMessageActionButtons(msgIndex));
        }
        target.appendChild(head);
    };

    if (hidden && kindHidden) return card;
    if (hidden) {
        appendHeader(card, roleLabel);
        card.classList.add("hidden-msg");
        const note = document.createElement("div");
        note.className = "msg-hidden-note";
        note.textContent = "Content hidden";
        card.appendChild(note);
        chatArea.appendChild(card);
        return card;
    }

    if (msg._reasoning && !hiddenKinds.has("reasoning")) {
        const { det, body } = buildReasoningBox(`(${msg._reasoning.length} chars)`);
        body.textContent = msg._reasoning;
        chatArea.appendChild(det);
    }

    const appendContent = (target) => {
        const body = document.createElement("div");
        if (msg.role === "assistant") {
            body.className = "msg-body content-body markdown-body md-msg";
            body.innerHTML = renderMarkdown(msg.content);
        } else {
            body.className = `msg-body${msg.role === "tool" ? " mono" : ""}`;
            body.textContent = msg.content;
        }
        target.appendChild(body);
    };

    const appendToolCalls = (target) => {
        const pre = document.createElement("div");
        pre.className = "msg-body mono";
        pre.textContent = msg.tool_calls.map((tc) => {
            let pretty = tc.function?.arguments || "";
            try { pretty = JSON.stringify(JSON.parse(pretty), null, 2); } catch {}
            return `${tc.function?.name || "tool"}(${pretty})`;
        }).join("\n\n");
        target.appendChild(pre);
    };

    if (isToolCallMsg && msg.content) {
        const responseCard = document.createElement("div");
        responseCard.className = "msg-card assistant";
        if (!hiddenKinds.has("assistant")) {
            appendHeader(responseCard, "RADo", false);
            appendContent(responseCard);
            chatArea.appendChild(responseCard);
        }
        if (kindHidden) return card;
        appendHeader(card, "RADo · Tool Call");
        appendToolCalls(card);
        chatArea.appendChild(card);
        return card;
    }

    if (kindHidden) return card;
    appendHeader(card, roleLabel);
    if (msg.content) appendContent(card);
    if (isToolCallMsg) appendToolCalls(card);

    chatArea.appendChild(card);
    return card;
}

let lastRenderedSessionId = null;

export function renderActiveSessionChat() {
    const sess = getActiveSession();
    // Re-rendering the same chat keeps the reader's position; switching chats goes to the bottom.
    const sameSession = lastRenderedSessionId === sess.id;
    const keepTop = chatArea.scrollTop;
    const follow = !sameSession || isNearBottom(chatArea);
    lastRenderedSessionId = sess.id;
    for (const stream of streamingSessions.values()) stream.ui = null;
    chatArea.innerHTML = "";
    rebuilding = true;
    try {
        if (!sess.messages.length) {
            renderEmptyState();
        } else {
            sess.messages.forEach((m, i) => renderMessageCard(m, i));
        }
        const stream = streamingSessions.get(sess.id);
        if (stream) {
            stream.ui = createStreamingCard();
            if (stream.content || stream.reasoning) {
                stream.ui.update({ content: stream.content, reasoning: stream.reasoning });
            }
        }
        const notice = generationNotices.get(sess.id);
        if (notice) appendSystemMessage(notice.text, notice.isError, notice.showRecovery);
    } finally {
        rebuilding = false;
    }
    if (follow) scrollChatToBottom();
    else chatArea.scrollTop = keepTop;
    if (!sameSession) newOutputTag.classList.add("hidden");
}

function buildReasoningBox(statusText) {
    const det = document.createElement("details");
    det.className = "reasoning-card";
    const sum = document.createElement("summary");
    sum.append("Reasoning ");
    const status = document.createElement("span");
    status.className = "reasoning-status";
    status.textContent = statusText;
    sum.appendChild(status);
    const body = document.createElement("div");
    body.className = "reasoning-body";
    det.append(sum, body);
    return { det, sum, status, body };
}

const NEAR_BOTTOM_PX = 24;

function isNearBottom(el) {
    return el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
}

export function createStreamingCard() {
    const empty = chatArea.querySelector(".empty-state");
    if (empty) empty.remove();

    const card = document.createElement("div");
    card.className = "msg-card assistant";

    const head = document.createElement("div");
    head.className = "msg-header";
    const role = document.createElement("span");
    role.className = "msg-role";
    role.textContent = "RADo · streaming…";
    head.appendChild(role);
    card.appendChild(head);

    const { det, sum, status, body: reasoningBody } = buildReasoningBox("(streaming...)");
    det.classList.add("hidden");
    det.open = true;

    const contentBody = document.createElement("div");
    contentBody.className = "msg-body content-body";
    card.appendChild(contentBody);

    // One text node per target for the whole turn; chunks are appended, never re-rendered.
    const reasoningNode = document.createTextNode("");
    reasoningBody.appendChild(reasoningNode);
    const contentNode = document.createTextNode("Thinking…");
    contentBody.appendChild(contentNode);

    let started = false;
    let reasoningDone = false;
    let userToggled = false;
    // click on <summary> is always user-initiated; programmatic `open` changes don't fire it.
    sum.addEventListener("click", () => { userToggled = true; });

    function finishReasoning() {
        if (reasoningDone || det.classList.contains("hidden")) return;
        reasoningDone = true;
        status.textContent = "(done)";
        if (!userToggled) det.open = false;
    }

    const followOnCreate = isNearBottom(chatArea);
    chatArea.append(det, card);
    if (followOnCreate) scrollChatToBottom();

    return {
        card,
        update({ content, reasoning }) {
            const chatWasNearBottom = isNearBottom(chatArea);
            if (!started) {
                started = true;
                contentNode.data = "";
            }
            if (reasoning) {
                if (!hiddenKinds.has("reasoning")) det.classList.remove("hidden");
                const stick = isNearBottom(reasoningBody);
                reasoningNode.appendData(reasoning);
                if (stick) reasoningBody.scrollTop = reasoningBody.scrollHeight;
            }
            if (content) {
                finishReasoning();
                contentNode.appendData(content);
            }
            if (chatWasNearBottom) scrollChatToBottom();
            else if (!rebuilding && (content || reasoning)) flagUnseenOutput();
        },
        remove() {
            det.remove();
            card.remove();
        }
    };
}
