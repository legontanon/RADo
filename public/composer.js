// Prompt box and send/stop buttons.
import { state } from "./state.js";
import { runningSessions } from "./run_state.js";

const userInput = document.getElementById("user-input");
const btnSend = document.getElementById("btn-send");
const btnStop = document.getElementById("btn-stop");

export function setBusyState() {
    const generating = runningSessions.has(state.activeSessionId);
    btnSend.classList.toggle("hidden", generating);
    btnStop.classList.toggle("hidden", !generating);
    btnSend.disabled = generating;
    userInput.disabled = generating;
}

export function focusPrompt() {
    userInput.focus();
}

export function insertIntoPrompt(text) {
    userInput.value += (userInput.value && !userInput.value.endsWith(" ") ? " " : "") + text + " ";
    userInput.focus();
}

export function restorePromptIfEmpty(text) {
    if (text && !userInput.value) {
        userInput.value = text;
        userInput.focus();
    }
}

// onSubmit receives the trimmed prompt text; onStop is called when the stop button is pressed.
export function initComposer({ onSubmit, onStop }) {
    btnSend.addEventListener("click", () => {
        const text = userInput.value.trim();
        if (!text) return;
        userInput.value = "";
        userInput.style.height = "auto";
        onSubmit(text);
    });

    btnStop.addEventListener("click", onStop);

    userInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            btnSend.click();
        }
    });

    userInput.addEventListener("input", () => {
        userInput.style.height = "auto";
        userInput.style.height = `${Math.min(180, userInput.scrollHeight)}px`;
    });
}
