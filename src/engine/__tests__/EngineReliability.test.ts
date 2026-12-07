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
	it("finds ripgrep bundled in a VS Code install found through its launcher on PATH", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skycode-vscode-"))
		// Isolate the resolver from any real VS Code install on the machine; the fixture is the only source.
		const envKeys = ["PATH", "LOCALAPPDATA", "ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] as const
		const savedEnv = new Map<string, string | undefined>(envKeys.map((key) => [key, process.env[key]]))
		try {
			const name = process.platform === "win32" ? "rg.exe" : "rg"
			const launcher = process.platform === "win32" ? "code.cmd" : "code"
			// Non-standard install: <root>/bin on PATH, ripgrep under <root>/resources/app.
			const binDirectory = path.join(dir, "bin")
			const modules = path.join(dir, "resources", "app", "node_modules", "@vscode", "ripgrep", "bin")
			await fs.mkdir(binDirectory, { recursive: true })
			await fs.mkdir(modules, { recursive: true })
			await fs.writeFile(path.join(binDirectory, launcher), "", { mode: 0o700 })
			const bundled = path.join(modules, name)
			await fs.writeFile(bundled, "", { mode: 0o700 })
			const extensionDirectory = path.join(dir, "extension")
			await fs.mkdir(extensionDirectory, { recursive: true })
			process.env.PATH = binDirectory
			for (const key of envKeys) if (key !== "PATH") delete process.env[key]
			// Exact equality proves the fixture was used, not a real install in a default location.
			assert.equal(await resolveNodeBinary(name, extensionDirectory), bundled)
		} finally {
			for (const [key, value] of savedEnv) {
				if (value === undefined) delete process.env[key]
				else process.env[key] = value
			}
			await fs.rm(dir, { recursive: true, force: true })
		}
	})
})
