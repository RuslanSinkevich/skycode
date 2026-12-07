import fs from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"

const writes = new Map<string, Promise<void>>()
const RETRYABLE = new Set(["EPERM", "EBUSY", "EACCES", "EAGAIN"])

/** Serialize writes within this process; retry sharing violations without deleting the old file. */
export function atomicWriteFile(filename: string, data: string): Promise<void> {
	const absolute = path.resolve(filename)
	const key = process.platform === "win32" ? absolute.toLowerCase() : absolute
	const task = (writes.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
		const temp = absolute + ".tmp." + Date.now() + "." + randomUUID().replace(/-/g, "") + ".json"
		try {
			await fs.writeFile(temp, data, { encoding: "utf8", mode: 0o600, flag: "wx" })
			for (let attempt = 0; ; attempt++) {
				try { await fs.rename(temp, absolute); return }
				catch (error) {
					if (attempt >= 6 || !RETRYABLE.has((error as NodeJS.ErrnoException).code ?? "")) throw error
					await delay(25 * 2 ** attempt)
				}
			}
		} finally {
			await fs.unlink(temp).catch(() => {})
		}
	})
	writes.set(key, task)
	const cleanup = () => { if (writes.get(key) === task) writes.delete(key) }
	void task.then(cleanup, cleanup)
	return task
}
