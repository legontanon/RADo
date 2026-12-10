import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

async function setup(savedWidth = null, viewportWidth = 1000) {
    const listeners = {};
    const windowListeners = {};
    const attributes = {};
    const writes = [];
    const window = {
        innerWidth: viewportWidth,
        addEventListener(type, callback) { windowListeners[type] = callback; }
    };
    const sidebar = {
        style: {},
        getBoundingClientRect() {
            const max = window.innerWidth * 0.85;
            const width = Number.parseFloat(this.style.width) || 310;
            return { width: Math.max(Math.min(200, max), Math.min(max, width)) };
        }
    };
    const handle = {
        addEventListener(type, callback) { listeners[type] = callback; },
        setAttribute(name, value) { attributes[name] = value; },
        setPointerCapture(id) { this.captured = id; }
    };
    const context = vm.createContext({ window });
    const storage = new vm.SyntheticModule(["KEYS", "readJsonStorage", "writeJsonStorage"], function () {
        this.setExport("KEYS", { explorerWidth: "width" });
        this.setExport("readJsonStorage", () => savedWidth);
        this.setExport("writeJsonStorage", (key, value) => writes.push({ key, value }));
    }, { context });
    const source = await readFile(new URL("../public/explorer_resize.js", import.meta.url), "utf8");
    const module = new vm.SourceTextModule(source, { context });
    await module.link(() => storage);
    await module.evaluate();
    module.namespace.initExplorerResize(sidebar, handle);
    const emit = (type, options = {}) => {
        const event = { preventDefault() { this.prevented = true; }, ...options };
        listeners[type](event);
        return event;
    };
    return { sidebar, handle, window, windowListeners, attributes, writes, emit };
}

test("dragging the left edge resizes within limits and saves the width", async () => {
    const app = await setup();
    const down = app.emit("pointerdown", { pointerType: "mouse", button: 0, pointerId: 1, clientX: 690 });
    assert.equal(down.prevented, true);
    assert.equal(app.handle.captured, 1);
    app.emit("pointermove", { pointerId: 2, clientX: 0 });
    assert.equal(app.sidebar.style.width, undefined);
    app.emit("pointermove", { pointerId: 1, clientX: 490 });
    assert.equal(app.sidebar.style.width, "510px");
    assert.equal(app.attributes["aria-valuenow"], "510");
    app.emit("pointermove", { pointerId: 1, clientX: 1000 });
    assert.equal(app.sidebar.style.width, "200px");
    app.emit("pointermove", { pointerId: 1, clientX: -500 });
    assert.equal(app.sidebar.style.width, "850px");
    app.emit("pointerup", { pointerId: 1 });
    assert.deepEqual(app.writes, [{ key: "width", value: 850 }]);
});

test("keyboard and touch resizing persist their values", async () => {
    const app = await setup(420);
    assert.equal(app.sidebar.style.width, "420px");
    assert.equal(app.emit("keydown", { key: "ArrowLeft" }).prevented, true);
    assert.equal(app.sidebar.style.width, "440px");
    app.emit("keydown", { key: "End" });
    assert.equal(app.sidebar.style.width, "200px");
    app.emit("pointerdown", { pointerType: "touch", pointerId: 2, clientX: 800 });
    app.emit("pointermove", { pointerId: 2, clientX: 700 });
    app.emit("pointercancel", { pointerId: 2 });
    assert.equal(app.sidebar.style.width, "300px");
    assert.equal(app.writes.at(-1).value, 300);
});

test("saved widths adapt to smaller viewports without overwriting the preference", async () => {
    const app = await setup(600, 300);
    assert.equal(app.sidebar.style.width, "600px");
    assert.equal(app.attributes["aria-valuenow"], "255");
    assert.equal(app.attributes["aria-valuemax"], "255");
    app.window.innerWidth = 1000;
    app.windowListeners.resize();
    assert.equal(app.attributes["aria-valuenow"], "600");
    assert.deepEqual(app.writes, []);
});
