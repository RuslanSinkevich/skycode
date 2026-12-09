import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { createEngineSettingsStatusReader, getEmbeddedAccessStatus, requiresEmbeddedLaunchApproval } from "./EngineSettingsStatus"

describe("Embedded access status", () => {
	it("defaults to trusted launch only after explicit pairing and supports opt-in confirmation", () => {
		assert.equal(requiresEmbeddedLaunchApproval(undefined), false)
		assert.equal(requiresEmbeddedLaunchApproval(false), false)
		assert.equal(requiresEmbeddedLaunchApproval(true), true)
	})
	it("reports live MCP, browser-only and transition states without credentials", () => {
		assert.deepEqual(getEmbeddedAccessStatus(false, false), { state: "closed", busy: false })
		assert.deepEqual(getEmbeddedAccessStatus(true, false), { state: "starting", busy: true })
		assert.deepEqual(getEmbeddedAccessStatus(false, true), { state: "stopping", busy: true })
		assert.deepEqual(getEmbeddedAccessStatus(false, false, { mcp: false, busy: false }), { state: "browser", busy: false })
		const server = { mcp: true, busy: true }
		assert.deepEqual(getEmbeddedAccessStatus(true, false, server), { state: "mcp", busy: true })
		assert.deepEqual(getEmbeddedAccessStatus(false, true, server), { state: "stopping", busy: true })
	})
})

describe("Engine settings status", () => {
	it("does not query an unavailable workspace", async () => {
		let calls = 0
		const read = createEngineSettingsStatusReader(async () => {
			calls++
			return { running: false, granted: false, receiptPresent: false }
		})
		assert.deepEqual(await read(undefined), { available: false, embedded: true })
		assert.equal(calls, 0)
	})

	it("coalesces concurrent requests and removes pairing identity", async () => {
		let calls = 0
		const read = createEngineSettingsStatusReader(async () => {
			calls++
			return {
				running: true,
				granted: true,
				managed: true,
				busy: false,
				host: "standalone",
				instanceId: "private-instance",
			}
		})
		const a = read("workspace-a")
		const b = read("workspace-a")
		const expected = {
			available: true,
			embedded: true,
			standalone: {
				running: true,
				granted: true,
				managed: true,
				busy: false,
				busyReasons: undefined,
				llmLoad: undefined,
			},
		}
		assert.deepEqual(await a, expected)
		assert.deepEqual(await b, expected)
		assert.equal(calls, 1)
		await read("workspace-b")
		assert.equal(calls, 2)
	})

	it("does not report a stopped engine when a known endpoint is temporarily unavailable", async () => {
		const read = createEngineSettingsStatusReader(async () => ({ running: false, granted: true, receiptPresent: true }))
		assert.deepEqual(await read("workspace"), { available: true, embedded: true, error: true })
	})

	it("returns a safe status error rather than raw local details", async () => {
		const read = createEngineSettingsStatusReader(async () => {
			throw new Error("private detail")
		})
		assert.deepEqual(await read("workspace"), { available: true, embedded: true, error: true })
	})
})
