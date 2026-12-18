// Shell command tools editor in the settings modal, backed by /api/commands (server flag --with-commands).
import { apiJson } from "./api.js";
import { getTools } from "./tool_registry.js";

const listEl = document.getElementById("commands-list");
const totalEl = document.getElementById("commands-total");
const msgEl = document.getElementById("commands-msg");
const addBtn = document.getElementById("btn-command-add");

const commandPath = (name) => `/api/commands/${encodeURIComponent(name)}`;
const send = (method, path, body) => apiJson(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
});

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function button(label, className, onClick) {
    const b = el("button", `tiny ${className}`.trim(), label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
}

function input(type, value, placeholder = "") {
    const node = el("input");
    node.type = type;
    if (type === "checkbox") node.checked = !!value;
    else node.value = value ?? "";
    if (placeholder) {
        node.placeholder = placeholder;
        node.setAttribute("aria-label", placeholder);
    }
    return node;
}

function labelled(text, control, title = "") {
    const label = el("label");
    if (title) label.title = title;
    label.append(control, text);
    return label;
}

function showMsg(text, color = "var(--muted)") {
    msgEl.textContent = text;
    msgEl.style.color = color;
}

// Runs one change and redraws the list from the server either way, so a refused toggle snaps back.
async function act(fn, done = "") {
    let text = done;
    let color = "var(--green)";
    try {
        await fn();
    } catch (err) {
        text = err.message;
        color = "var(--red)";
    }
    if (await reload()) showMsg(text, color);
}

function buildArgRow(arg) {
    const row = el("div", "command-arg");
    const name = input("text", arg.name, "name");
    const type = el("select");
    type.setAttribute("aria-label", "type");
    for (const kind of ["text", "flag"]) type.append(new Option(kind, kind));
    type.value = arg.type;
    const mandatory = input("checkbox", arg.mandatory);
    const defaultText = input("text", arg.type === "text" ? arg.default : "", "default");
    const defaultFlag = input("checkbox", arg.type === "flag" && arg.default);
    const defaultFlagLabel = labelled("on by default", defaultFlag);
    const description = input("text", arg.description, "description for the model");
    const syncType = () => {
        defaultText.hidden = type.value !== "text";
        defaultFlagLabel.hidden = type.value !== "flag";
    };
    type.addEventListener("change", syncType);
    syncType();
    row.append(name, type, labelled("mandatory", mandatory), defaultText, defaultFlagLabel, description,
        button("✕", "danger", () => row.remove()));
    row.readArg = () => ({
        name: name.value.trim(),
        type: type.value,
        mandatory: mandatory.checked,
        default: type.value === "flag" ? defaultFlag.checked : defaultText.value,
        description: description.value.trim()
    });
    return row;
}

// Inline editor used both for a new command (cmd === null) and for an existing one.
function buildEditor(cmd, onClose) {
    const box = el("div", "command-editor");
    const name = input("text", cmd?.name, "name (letters, digits and _)");
    const description = input("text", cmd?.description, "description for the model");
    const definition = el("textarea");
    definition.rows = 3;
    definition.placeholder = "grep -rn #?{ignore_case:-i} -e #${pattern} ./#${path}";
    definition.setAttribute("aria-label", "definition");
    definition.value = cmd?.definition ?? "";
    const args = el("div", "command-args");
    for (const arg of cmd?.args ?? []) args.append(buildArgRow(arg));
    const timeout = input("number", cmd?.timeout_s ?? 30);
    timeout.min = "1";
    timeout.max = "600";
    const enabled = input("checkbox", cmd?.enabled);

    const save = button("Save", "primary", async () => {
        const newName = name.value.trim();
        if (!newName) return showMsg("A command name is required.", "var(--red)");
        if (getTools().some((tool) => tool.function?.name === newName)) {
            return showMsg(`"${newName}" is the name of a browser tool; choose another name.`, "var(--red)");
        }
        const body = {
            name: newName,
            description: description.value.trim(),
            definition: definition.value,
            args: [...args.children].map((row) => row.readArg()),
            timeout_s: Number(timeout.value),
            enabled: enabled.checked
        };
        let saved;
        try {
            saved = (await send("PUT", commandPath(cmd?.name ?? newName), body)).command;
        } catch (err) {
            return showMsg(err.message, "var(--red)"); // the editor stays open so nothing typed is lost
        }
        if (!(await reload())) return;
        if (saved.problems.length) showMsg(`Saved "${saved.name}", but it cannot be enabled yet: ${saved.problems.join(" ")}`, "var(--amber)");
        else showMsg(`Saved "${saved.name}" (${saved.enabled ? "enabled" : "disabled"}).`, "var(--green)");
    });

    const actions = el("div", "memory-actions");
    actions.append(
        button("+ Argument", "", () => args.append(buildArgRow({ name: "", type: "text", mandatory: false, default: "", description: "" }))),
        labelled("timeout (s)", timeout),
        labelled("Enabled", enabled, "Offered to the model once the definition is valid."),
        save,
        button("Cancel", "", onClose)
    );
    box.append(name, description, definition, args, actions);
    return box;
}

function renderList(data) {
    const commands = data.commands;
    totalEl.textContent = `${commands.filter((cmd) => cmd.enabled).length} of ${commands.length} enabled · ${data.file}`;
    listEl.textContent = "";
    if (!commands.length) listEl.append(el("div", "memory-meta", "No commands defined."));
    for (const cmd of commands) {
        const row = el("div", `memory-row${cmd.problems.length ? " blocked" : ""}`);
        const head = el("div", "memory-row-head");
        const title = el("div");
        const argNames = cmd.args.map((arg) => `${arg.name}${arg.mandatory ? "*" : ""}`).join(", ");
        title.append(el("span", "memory-key", cmd.name), " ",
            el("span", "memory-meta", `${argNames || "no arguments"} · ${cmd.timeout_s} s timeout`));

        const enabled = input("checkbox", cmd.enabled);
        enabled.disabled = cmd.problems.length > 0;
        enabled.addEventListener("change", () => act(() => send("PATCH", `${commandPath(cmd.name)}/enabled`, { enabled: enabled.checked })));
        const enabledLabel = labelled("Enabled", enabled,
            cmd.problems.length ? "Fix the problems below to enable this command." : "An enabled command is offered to the model as a tool.");

        const body = el("div");
        body.append(el("div", "memory-meta", cmd.description), el("pre", "memory-value", cmd.definition),
            ...cmd.problems.map((problem) => el("div", "command-problem", problem)));
        const actions = el("div", "memory-actions");
        actions.append(
            enabledLabel,
            button("Edit", "", () => body.replaceWith(buildEditor(cmd, refreshCommandsPanel))),
            button("Delete", "danger", () => act(() => send("DELETE", commandPath(cmd.name)), `Deleted "${cmd.name}".`))
        );
        head.append(title, actions);
        row.append(head, body);
        listEl.append(row);
    }
}

async function reload() {
    try {
        renderList(await apiJson("/api/commands"));
    } catch (err) {
        // Also the answer when the server runs without --with-commands, or rado_commands.json is unusable.
        totalEl.textContent = "";
        listEl.textContent = "";
        addBtn.disabled = true;
        showMsg(err.message, "var(--red)");
        return false;
    }
    addBtn.disabled = false;
    return true;
}

export async function refreshCommandsPanel() {
    showMsg("");
    await reload();
}

export function initCommandsPanel() {
    document.getElementById("btn-commands-refresh").addEventListener("click", refreshCommandsPanel);
    addBtn.addEventListener("click", () => {
        if (listEl.querySelector(".command-editor.new")) return;
        const editor = buildEditor(null, () => editor.remove());
        editor.classList.add("new");
        listEl.prepend(editor);
    });
}
