import assert from "node:assert/strict";
import test from "node:test";
import { toLlamaConversation, fromLlamaExport } from "../public/llama_export.js";

test("converts a chat with tool calls to a linear llama.cpp conversation", () => {
    const calls = [{ id: "c1", type: "function", function: { name: "ls", arguments: "{}" } }];
    const out = toLlamaConversation({
        id: "sess_1", title: "Demo", createdAt: 1000, updatedAt: 2000,
        messages: [
            { role: "user", content: "hi" },
            { role: "assistant", content: "", _reasoning: "thinking", tool_calls: calls },
            { role: "tool", tool_call_id: "c1", _toolName: "ls", content: "a.txt" },
            { role: "assistant", content: "done" }
        ]
    });
    assert.deepEqual(out.conv, { id: "sess_1", name: "Demo", lastModified: 2000, currNode: "sess_1-m3" });
    const [root, user, asst, tool, last] = out.messages;
    assert.equal(root.type, "root");
    assert.equal(root.parent, null);
    assert.deepEqual(root.children, [user.id]);
    assert.equal(asst.parent, user.id);
    assert.equal(asst.thinking, "thinking");
    assert.deepEqual(JSON.parse(asst.toolCalls), calls);
    assert.equal(tool.toolCallId, "c1");
    assert.equal(last.parent, tool.id);
    assert.deepEqual(last.children, []);
    assert.ok(out.messages.every((m) => m.convId === "sess_1"));
});

test("an empty chat is just the root message", () => {
    const out = toLlamaConversation({ id: "s", title: "", messages: [] });
    assert.equal(out.messages.length, 1);
    assert.equal(out.conv.currNode, "s-root");
    assert.equal(out.conv.name, "New Chat");
});

test("export then import round-trips into a new chat", () => {
    const calls = [{ id: "c1", type: "function", function: { name: "ls", arguments: "{}" } }];
    const src = {
        id: "sess_1", title: "Demo", createdAt: 1000, updatedAt: 2000,
        messages: [
            { role: "user", content: "hi" },
            { role: "assistant", content: "", _reasoning: "thinking", tool_calls: calls },
            { role: "tool", tool_call_id: "c1", _toolName: "ls", content: "a.txt" },
            { role: "assistant", content: "done" }
        ]
    };
    const [back] = fromLlamaExport([toLlamaConversation(src)]);
    assert.notEqual(back.id, src.id);
    assert.equal(back.title, "Demo");
    assert.deepEqual(back.messages, src.messages);
});

test("import follows the current branch, inlines text files and drops unanswered tool calls", () => {
    const m = (id, parent, role, content, extra = {}) => ({ id, convId: "x", type: "text", timestamp: 1, role, content, parent, thinking: "", children: [], ...extra });
    const call = JSON.stringify([{ id: "k", type: "function", function: { name: "ls", arguments: "{}" } }]);
    const data = {
        conv: { id: "x", name: "Branchy", lastModified: 5, currNode: "b2" },
        messages: [
            { ...m("r", null, "system", ""), type: "root" },
            m("u", "r", "user", "q", { extra: [{ type: "textFile", name: "n.txt", content: "FILE" }, { type: "imageFile", name: "i.png", base64Url: "x" }] }),
            m("a1", "u", "assistant", "abandoned"),
            m("b2", "u", "assistant", "kept", { toolCalls: call })
        ]
    };
    const [sess] = fromLlamaExport(data);
    assert.deepEqual(sess.messages.map((x) => x.content), ["q\n\n[Attached file: n.txt]\nFILE", "kept"]);
    assert.equal(sess.messages[1].tool_calls, undefined);
});

test("import rejects files that are not llama.cpp exports", () => {
    assert.throws(() => fromLlamaExport({ foo: 1 }));
    assert.throws(() => fromLlamaExport([]));
});
