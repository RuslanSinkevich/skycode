import { lstat, readFile } from "node:fs/promises"
import path from "node:path"
import { Logger } from "@/shared/services/Logger"
import { atomicWriteFile } from "@/core/storage/atomic-write"
import { BROWSER_TRANSPORT_DIAGNOSTICS, classifyDiagnostic } from "./EngineDiagnostics"

const LIMIT = 256
const allowed = new Set([
	...BROWSER_TRANSPORT_DIAGNOSTICS,
	"Engine started", "Engine stopped", "Engine startup failed",
	"Filesystem rename denied or busy (atomic write)", "TypeError: cannot read timestamp of undefined message",
	"Ripgrep binary unavailable", "Provider authentication failed or missing credentials", "Provider rate limit",
	"Provider or resource access denied", "Operation timed out", "Network connection failed",
	"Provider or upstream server error", "State persistence failed", "Other error (raw details withheld)",
])
type Entry = { at: number; level: "WARN" | "ERROR" | "INFO"; category: string }
const filename = (directory: string) => path.join(directory, "engine-diagnostics.json")

export async function readEngineJournal(directory: string): Promise<Entry[]> {
	try {
		const file = filename(directory)
		const info = await lstat(file)
		if (!info.isFile() || info.size > 128 * 1024) return []
		const entries: unknown = JSON.parse(await readFile(file, "utf8"))
		if (!Array.isArray(entries)) return []
		return entries.filter((e): e is Entry => !!e && Number.isFinite(e.at) &&
			["INFO", "WARN", "ERROR"].includes(e.level) && allowed.has(e.category))
			.slice(-LIMIT).map(e => ({ at: e.at, level: e.level, category: e.category }))
	} catch { return [] }
}

/** Persist only fixed categories. No prompt, credential, file path, or provider body is written. */
export async function openEngineJournal(directory: string) {
	const entries = await readEngineJournal(directory)
	let tail: Promise<void> = Promise.resolve()
	let scheduled = false
	let dirty = false
	let closing = false
	function persist() {
		if (scheduled) return
		scheduled = true
		tail = tail.catch(() => {}).then(async () => {
			try {
				while (dirty) {
					dirty = false
					await atomicWriteFile(filename(directory), JSON.stringify(entries))
				}
			} catch { /* Diagnostic disk failures must not crash the Engine. */ }
			finally { scheduled = false }
		})
	}
	function append(level: Entry["level"], category: string) {
		entries.push({ at: Date.now(), level, category })
		if (entries.length > LIMIT) entries.shift()
		dirty = true
		persist()
	}
	append("INFO", "Engine started")
	const unsubscribe = Logger.observe((level, message) => {
		if (level === "WARN" || level === "ERROR") append(level, classifyDiagnostic(message))
	})
	return {
		async close(reason: "stop" | "failed") {
			if (closing) return
			closing = true
			unsubscribe()
			append(reason === "stop" ? "INFO" : "ERROR", reason === "stop" ? "Engine stopped" : "Engine startup failed")
			await tail
		},
	}
}
