const listeners = new Map();

export function on(event, listener) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    const subscribers = listeners.get(event);
    subscribers.add(listener);
    return () => {
        subscribers.delete(listener);
        if (!subscribers.size && listeners.get(event) === subscribers) listeners.delete(event);
    };
}

export async function emit(event, detail) {
    await Promise.all([...listeners.get(event) || []].map(async (listener) => listener(detail)));
}
