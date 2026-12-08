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
import { discoverEnginePairing, publishEnginePairing } from "../EnginePairing"
import { authorizeManagedWorkspace, revokeManagedWorkspace, startManagedEngine } from "../EngineManager"

describe("Engine reliability", () => {
	it("prefers the paired editor and preserves explicit standalone selection", async () => {
		const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "skycode-pairing-"))
		const cleanup: Array<() => Promise<void>> = []
		try {
			const token = "a".repeat(64)
			const standaloneId = "b".repeat(32)
			const embeddedId = "c".repeat(32)
			cleanup.push(await publishEnginePairing({ workspace, host: "standalone" }, "ws://127.0.0.1:12345/rpc", token, standaloneId))
			assert.equal((await discoverEnginePairing(workspace))?.instanceId, standaloneId)
			const releaseEditor = await publishEnginePairing({ workspace, host: "embedded" }, "ws://127.0.0.1:12346/rpc", token, embeddedId)
			cleanup.push(releaseEditor)
			assert.equal((await discoverEnginePairing(workspace))?.instanceId, embeddedId)
			assert.equal((await discoverEnginePairing(workspace, "standalone"))?.instanceId, standaloneId)
			await releaseEditor()
			assert.equal((await discoverEnginePairing(workspace))?.instanceId, standaloneId)
		} finally {
			for (const release of cleanup.reverse()) await release()
			await fs.rm(workspace, { recursive: true, force: true })
		}
	})
	it("does not spawn a managed standalone engine while an editor pairing exists", async () => {
		const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "skycode-editor-owner-"))
		let release: (() => Promise<void>) | undefined
		try {
			await authorizeManagedWorkspace(workspace)
			release = await publishEnginePairing({ workspace, host: "embedded" }, "ws://127.0.0.1:12345/rpc", "a".repeat(64), "b".repeat(32))
			await assert.rejects(startManagedEngine(workspace), /VS Code Engine is paired/)
			assert.equal(await discoverEnginePairing(workspace, "standalone"), undefined)
		} finally {
			await release?.()
			await revokeManagedWorkspace(workspace)
			await fs.rm(workspace, { recursive: true, force: true })
		}
	})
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
	it("finds ripgrep in a VS Code 1.122 release-hash folder without scanning other subfolders", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skycode-vscode-release-"))
		// Isolate from real installs and from a ripgrep already on PATH; the fixture is the only source.
		const envKeys = ["PATH", "LOCALAPPDATA", "ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] as const
		const savedEnv = new Map<string, string | undefined>(envKeys.map((key) => [key, process.env[key]]))
		try {
			const name = process.platform === "win32" ? "rg.exe" : "rg"
			const launcher = process.platform === "win32" ? "code.cmd" : "code"
			const appDirectory = path.join(dir, "bin")
			await fs.mkdir(appDirectory, { recursive: true })
			await fs.writeFile(path.join(appDirectory, launcher), "", { mode: 0o700 })
			process.env.PATH = appDirectory
			for (const key of envKeys) if (key !== "PATH") delete process.env[key]
			const extensionDirectory = path.join(dir, "extension")
			await fs.mkdir(extensionDirectory, { recursive: true })
			const platformArch = process.platform + "-" + process.arch
			const modules = path.join("node_modules", "@vscode", "ripgrep-universal", "bin", platformArch)
			// New layout: resources/app/<commitHash>/resources/app/node_modules/@vscode/ripgrep-universal/bin/<platform>-<arch>.
			const releaseApp = path.join(dir, "resources", "app", "3f7f6a4b2c1d0e9a8b7c6d5e4f3a2b1c0d9e8f7a", "resources", "app")
			const bundled = path.join(releaseApp, modules, name)
			await fs.mkdir(path.dirname(bundled), { recursive: true })
			await fs.writeFile(bundled, "", { mode: 0o700 })
			// Exact equality proves the nested release folder was used, not a real install.
			assert.equal(await resolveNodeBinary(name, extensionDirectory), bundled)
			// A sibling folder that is not a release hash must not be scanned.
			const other = path.join(dir, "resources", "app", "locales", "node_modules", "@vscode", "ripgrep", "bin")
			await fs.mkdir(other, { recursive: true })
			await fs.writeFile(path.join(other, name), "", { mode: 0o700 })
			await fs.rm(bundled)
			// A real install or a system ripgrep may still be reachable on macOS/Linux, so only assert that the
			// non-hash sibling folder is never picked: either another path is returned or the resolver gives up.
			let resolved: string | undefined
			try {
				resolved = await resolveNodeBinary(name, extensionDirectory)
			} catch (error) {
				assert.match(String(error), /unavailable/)
			}
			if (resolved !== undefined) assert.notEqual(resolved, path.join(other, name))
		} finally {
			for (const [key, value] of savedEnv) {
				if (value === undefined) delete process.env[key]
				else process.env[key] = value
			}
			await fs.rm(dir, { recursive: true, force: true })
		}
	})
})
