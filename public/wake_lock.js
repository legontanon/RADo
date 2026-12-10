import { log } from "./logger.js";
import { runningSessions } from "./run_state.js";

let wakeLock = null;
let requestPending = false;
let unsupportedReported = false;
let stateVersion = 0;

function releaseWakeLock(lock) {
    lock.release().catch((err) => log.ui.warn("Could not release screen wake lock:", err));
}

export function updateWakeLock() {
    stateVersion++;
    if (!runningSessions.size || document.visibilityState !== "visible") {
        if (wakeLock) {
            const lock = wakeLock;
            wakeLock = null;
            releaseWakeLock(lock);
        }
        return;
    }
    if (wakeLock || requestPending) return;
    if (!navigator.wakeLock) {
        if (!unsupportedReported) {
            log.ui.warn("Screen wake lock is unavailable in this browser or context.");
            unsupportedReported = true;
        }
        return;
    }

    requestPending = true;
    const requestVersion = stateVersion;
    navigator.wakeLock.request("screen").then((lock) => {
        requestPending = false;
        if (lock.released) {
            log.ui.warn("Screen wake lock was released before it could be used.");
            if (requestVersion !== stateVersion) updateWakeLock();
            return;
        }
        if (!runningSessions.size || document.visibilityState !== "visible") {
            releaseWakeLock(lock);
            return;
        }
        wakeLock = lock;
        lock.addEventListener("release", () => {
            if (wakeLock === lock) wakeLock = null;
        });
    }).catch((err) => {
        requestPending = false;
        log.ui.warn("Could not acquire screen wake lock:", err);
        if (requestVersion !== stateVersion) updateWakeLock();
    });
}

document.addEventListener("visibilitychange", updateWakeLock);
