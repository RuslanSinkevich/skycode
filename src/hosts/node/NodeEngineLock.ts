import { open, readFile, unlink, lstat, link } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"

function code(error: unknown) {
	return (error as NodeJS.ErrnoException).code
}

async function ownerIsDead(filename: string): Promise<boolean> {
	const info = await lstat(filename)
	if (!info.isFile() || info.size > 64) throw new Error("Invalid engine.lock; inspect locally")
	const raw = (await readFile(filename, "utf8")).trim()
	if (!/^[1-9]\d{0,9}$/.test(raw)) throw new Error("Invalid engine.lock; inspect locally")
	const pid = Number(raw)
	if (!Number.isSafeInteger(pid) || pid > 2147483647) throw new Error("Invalid engine.lock PID")
	try {
		process.kill(pid, 0)
		return false
	} catch (error) {
		if (code(error) === "ESRCH") return true
		if (code(error) === "EPERM") return false
		throw error
	}
}

/** Publish a fully populated lock atomically. A live or ambiguous PID is never reclaimed. */
export async function acquireEngineLock(filename: string): Promise<() => Promise<void>> {
	const candidate = filename + "." + randomUUID() + ".candidate"
	const handle = await open(candidate, "wx", 0o600)
	try {
		try {
			await handle.writeFile(String(process.pid))
		} finally {
			await handle.close()
		}
		for (let attempt = 0; attempt < 20; attempt++) {
			try {
				await link(candidate, filename)
				return async () => {
					await unlink(filename)
				}
			} catch (error) {
				if (code(error) !== "EEXIST") throw error
			}
			// Serialize stale-lock recovery; normal creation still uses atomic exclusive link.
			const guardPath = filename + ".recovery"
			let guard
			try {
				guard = await open(guardPath, "wx", 0o600)
			} catch (error) {
				if (code(error) !== "EEXIST") throw error
				await delay(50)
				continue
			}
			try {
				let dead: boolean
				try {
					dead = await ownerIsDead(filename)
				} catch (error) {
					if (code(error) === "ENOENT") continue
					throw error
				}
				if (!dead) throw new Error("Engine data directory is locked by a live process")
				await unlink(filename)
			} finally {
				await guard.close()
				await unlink(guardPath)
			}
		}
		throw new Error("Engine lock recovery is busy or interrupted; inspect engine.lock.recovery locally")
	} finally {
		await unlink(candidate).catch(() => {})
	}
}
