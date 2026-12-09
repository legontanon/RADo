// window_drag.js
// Floating window stacking and dragging.

let zCounter = 45;

export function bringToFront(el) {
    zCounter += 1;
    el.style.zIndex = String(zCounter);
}

export function makeWindowDraggable(winEl, handleEl) {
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
