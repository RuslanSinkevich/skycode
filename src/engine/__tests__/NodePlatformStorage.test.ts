import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, it } from "mocha"
import { openNodeStateStorage } from "../../hosts/node/NodeStateStorage"

describe("Node platform state", () => {
	it("does not create protected state in explicit memory-only mode", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "skycode-storage-"))
		let storage: Awaited<ReturnType<typeof openNodeStateStorage>> | undefined
		try {
			storage = await openNodeStateStorage(dir, { memoryOnly: true })
			await storage.context.secrets.store("test", "sample")
			assert.equal(await storage.context.secrets.get("test"), "sample")
			await storage.close()
			storage = await openNodeStateStorage(dir, { memoryOnly: true })
			assert.equal(await storage.context.secrets.get("test"), undefined)
			await assert.rejects(stat(path.join(dir, "protected.json")), { code: "ENOENT" })
		} finally {
			await storage?.close()
			await rm(dir, { recursive: true, force: true })
		}
	})
	it("persists protected values using the injected platform adapter, in order", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "skycode-storage-"))
		const protection = {
			encrypt: async (value: string) => Buffer.from(value).toString("hex"),
			decrypt: async (value: string) => Buffer.from(value, "hex").toString(),
		}
		let storage: Awaited<ReturnType<typeof openNodeStateStorage>> | undefined
		try {
			storage = await openNodeStateStorage(dir, { protection })
			await storage.context.secrets.delete("absent")
			await assert.rejects(stat(path.join(dir, "protected.json")), { code: "ENOENT" })
			await Promise.all([storage.context.secrets.store("test", "first"), storage.context.secrets.store("test", "second")])
			await storage.close()
			storage = await openNodeStateStorage(dir, { protection })
			assert.equal(await storage.context.secrets.get("test"), "second")
			await storage.context.secrets.delete("test")
			assert.equal(await storage.context.secrets.get("test"), undefined)
		} finally {
			await storage?.close()
			await rm(dir, { recursive: true, force: true })
		}
	})
	it("round-trips actual Windows DPAPI across reopen", async function () {
		if (process.platform !== "win32") this.skip()
		this.timeout(30000)
		const dir = await mkdtemp(path.join(os.tmpdir(), "skycode-storage-"))
		const sample = "пример Unicode\n"
		let storage: Awaited<ReturnType<typeof openNodeStateStorage>> | undefined
		try {
			storage = await openNodeStateStorage(dir)
			await storage.context.secrets.store("test", sample)
			const raw = await readFile(path.join(dir, "protected.json"), "utf8")
			assert.ok(!raw.includes(sample.trim()))
			assert.ok(!raw.includes(Buffer.from(sample).toString("base64")))
			await storage.close()
			storage = await openNodeStateStorage(dir)
			assert.equal(await storage.context.secrets.get("test"), sample)
			await storage.context.secrets.delete("test")
		} finally {
			await storage?.close()
			await rm(dir, { recursive: true, force: true })
		}
	})
})
