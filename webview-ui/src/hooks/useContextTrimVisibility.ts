import { useSyncExternalStore } from "react"

const KEY = "skycode.showContextTrim"
let fallback = false
const listeners = new Set<() => void>()

function getSnapshot(): boolean {
	try {
		return localStorage.getItem(KEY) === "true"
	} catch {
		return fallback
	}
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener)
	const onStorage = (event: StorageEvent) => {
		if (event.key === KEY || event.key === null) listener()
	}
	window.addEventListener("storage", onStorage)
	return () => {
		listeners.delete(listener)
		window.removeEventListener("storage", onStorage)
	}
}

export function setShowContextTrim(value: boolean): void {
	fallback = value
	try {
		localStorage.setItem(KEY, String(value))
	} catch {
		// Still usable in this webview when browser storage is unavailable.
	}
	for (const listener of listeners) listener()
}

/** A presentation-only preference; never changes the context manager or stored messages. */
export function useShowContextTrim(): boolean {
	return useSyncExternalStore(subscribe, getSnapshot, () => false)
}
