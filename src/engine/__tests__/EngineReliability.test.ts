import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { describe, it } from "mocha"
import { atomicWriteFile } from "../../core/storage/atomic-write"
import { acquireEngineLock } from "../../hosts/node/NodeEngineLock"
import { resolveNodeBinary } from "../../hosts/node/NodeBinaryResolver"

describe("Engine reliability", () => {
	it("reclaims a dead owner and excludes concurrent writers", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skycode-lock-"))
		const lock = path.join(dir, "engine.lock")
		let release: (() => Promise<void>) | undefined
		try {
			const { stdout } = await promisify(execFile)(process.execPath, ["-e", "console.log(process.pid)"], { windowsHide: true })
			await fs.writeFile(lock, stdout.trim())
			release = await acquireEngineLock(lock)
			assert.equal(await fs.readFile(lock, "utf8"), String(process.pid))
			await assert.rejects(acquireEngineLock(lock), /locked by a live process/)
			assert.equal(await fs.readFile(lock, "utf8"), String(process.pid))
			await release()
			release = undefined
			await fs.writeFile(lock, "unknown")
			await assert.rejects(acquireEngineLock(lock), /Invalid engine.lock/)
			assert.equal(await fs.readFile(lock, "utf8"), "unknown")
		} finally {
			await release?.()
			await fs.rm(dir, { recursive: true, force: true })
		}
	})
	it("retries temporary rename errors without deleting the previous file and preserves write order", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skycode-atomic-"))
		const file = path.join(dir, "state.json")
		const original = fs.rename
		let failures = 0
		try {
			await fs.writeFile(file, "old")
			fs.rename = async (from, to) => {
				if (to === file && failures++ < 2) {
					assert.equal(await fs.readFile(file, "utf8"), "old")
					throw Object.assign(new Error("busy"), { code: "EPERM" })
				}
				return original(from, to)
			}
			await Promise.all([atomicWriteFile(file, "first"), atomicWriteFile(file, "second")])
			assert.equal(await fs.readFile(file, "utf8"), "second")
			assert.deepEqual(await fs.readdir(dir), ["state.json"])
			fs.rename = async () => { throw Object.assign(new Error("denied"), { code: "ENOSPC" }) }
			await assert.rejects(atomicWriteFile(file, "third"), /denied/)
			assert.equal(await fs.readFile(file, "utf8"), "second")
		} finally {
			fs.rename = original
			await fs.rm(dir, { recursive: true, force: true })
		}
	})
	it("resolves an explicitly configured binary without spawning a shell", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skycode-binary-"))
		try {
			const name = process.platform === "win32" ? "rg.exe" : "rg"
			const binary = path.join(dir, name)
			await fs.writeFile(binary, "", { mode: 0o700 })
			assert.equal(await resolveNodeBinary(name, dir, binary), binary)
			await assert.rejects(resolveNodeBinary(name, dir, path.join(dir, "absent")), /unavailable/)
			await assert.rejects(resolveNodeBinary("other", dir), /Unsupported/)
		} finally {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})
})
