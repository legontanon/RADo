// window_drag.js
// Floating window stacking, dragging and keeping windows inside the viewport.

const MARGIN = 8;
const windows = new Set();
let zCounter = 45;

// Pulls a window fully into view: shrinks it to the viewport, then moves it so its header stays reachable.
// Reads computed styles, which also hold the specified px values while the window is hidden.
export function fitWindowToViewport(el) {
    const cs = getComputedStyle(el);
    const minW = parseFloat(cs.minWidth) || 0;
    const minH = parseFloat(cs.minHeight) || 0;
    const w = Math.max(minW, Math.min(parseFloat(cs.width) || minW, window.innerWidth - 2 * MARGIN));
    const h = Math.max(minH, Math.min(parseFloat(cs.height) || minH, window.innerHeight - 2 * MARGIN));
    const left = Math.max(MARGIN, Math.min(parseFloat(cs.left) || 0, window.innerWidth - w - MARGIN));
    const top = Math.max(MARGIN, Math.min(parseFloat(cs.top) || 0, window.innerHeight - h - MARGIN));
    el.style.width = `${w}px`;
    el.style.height = `${h}px`;
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
}

// Browser zoom and window resizes change the viewport size in CSS pixels, so windows are re-fitted each time.
window.addEventListener("resize", () => windows.forEach(fitWindowToViewport));

export function bringToFront(el) {
    zCounter += 1;
    el.style.zIndex = String(zCounter);
    fitWindowToViewport(el);
}

export function makeWindowDraggable(winEl, handleEl) {
    windows.add(winEl);
    let dragging = false;
    let startX = 0, startY = 0, origL = 0, origT = 0;

    handleEl.addEventListener("mousedown", (e) => {
        if (e.target.closest("button")) return;
        dragging = true;
        bringToFront(winEl);
        const rect = winEl.getBoundingClientRect();
        startX = e.clientX;
        startY = e.clientY;
        origL = rect.left;
        origT = rect.top;
        e.preventDefault();
    });

    window.addEventListener("mousemove", (e) => {
        if (!dragging) return;
        const nx = Math.max(0, Math.min(window.innerWidth - 120, origL + (e.clientX - startX)));
        const ny = Math.max(0, Math.min(window.innerHeight - 60, origT + (e.clientY - startY)));
        winEl.style.left = `${nx}px`;
        winEl.style.top = `${ny}px`;
    });

    window.addEventListener("mouseup", () => {
        dragging = false;
    });

    winEl.addEventListener("mousedown", () => bringToFront(winEl));
}
