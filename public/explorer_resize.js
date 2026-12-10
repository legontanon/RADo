import { KEYS, readJsonStorage, writeJsonStorage } from "./storage.js";

const MIN_WIDTH = 200;
const DEFAULT_WIDTH = 310;
const WIDTH_STEP = 20;

export function initExplorerResize(sidebar, handle) {
    const storedWidth = readJsonStorage(KEYS.explorerWidth, null);
    const savedWidth = typeof storedWidth === "number" && Number.isFinite(storedWidth) && storedWidth > 0
        ? storedWidth : null;
    if (savedWidth !== null) {
        sidebar.style.width = `${savedWidth}px`;
    }

    const limits = () => {
        const max = window.innerWidth * 0.85;
        return { min: Math.min(MIN_WIDTH, max), max };
    };
    const clamp = (width) => {
        const { min, max } = limits();
        return Math.max(min, Math.min(max, width));
    };
    const currentWidth = () => sidebar.getBoundingClientRect().width || clamp(savedWidth || DEFAULT_WIDTH);
    const updateAria = () => {
        const { min, max } = limits();
        handle.setAttribute("aria-valuemin", String(Math.round(min)));
        handle.setAttribute("aria-valuemax", String(Math.round(max)));
        handle.setAttribute("aria-valuenow", String(Math.round(currentWidth())));
    };
    const setWidth = (width) => {
        sidebar.style.width = `${clamp(width)}px`;
        updateAria();
    };
    const saveWidth = () => writeJsonStorage(KEYS.explorerWidth, currentWidth());
    let drag = null;

    handle.addEventListener("pointerdown", (event) => {
        if (drag || (event.pointerType === "mouse" && event.button !== 0)) return;
        drag = { id: event.pointerId, x: event.clientX, width: currentWidth() };
        handle.setPointerCapture(event.pointerId);
        event.preventDefault();
    });
    handle.addEventListener("pointermove", (event) => {
        if (drag?.id !== event.pointerId) return;
        setWidth(drag.width + drag.x - event.clientX);
    });
    const endDrag = (event) => {
        if (drag?.id !== event.pointerId) return;
        drag = null;
        saveWidth();
    };
    handle.addEventListener("pointerup", endDrag);
    handle.addEventListener("pointercancel", endDrag);
    handle.addEventListener("lostpointercapture", endDrag);
    handle.addEventListener("keydown", (event) => {
        let width;
        if (event.key === "ArrowLeft") width = currentWidth() + WIDTH_STEP;
        else if (event.key === "ArrowRight") width = currentWidth() - WIDTH_STEP;
        else if (event.key === "Home") width = limits().max;
        else if (event.key === "End") width = limits().min;
        else return;
        event.preventDefault();
        setWidth(width);
        saveWidth();
    });
    window.addEventListener("resize", updateAria);
    updateAria();
}
