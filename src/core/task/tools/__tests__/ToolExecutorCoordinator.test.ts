import assert from "node:assert/strict"
import { describe, it } from "mocha"
import type { ToolUse } from "@core/assistant-message"
import { SkycodeDefaultTool } from "@/shared/tools"
import { ToolExecutorCoordinator } from "../ToolExecutorCoordinator"
import type { TaskConfig } from "../types/TaskConfig"

const config = () => ({ taskState: { abort: false } }) as TaskConfig
const block = (name: SkycodeDefaultTool) => ({ type: "tool_use", name, params: {}, partial: false }) as ToolUse

describe("ToolExecutorCoordinator shared file mutation guard", () => {
	it("blocks concurrent native writers while allowing read-only tools", async () => {
		const a = new ToolExecutorCoordinator()
		const b = new ToolExecutorCoordinator()
		let release = () => {}
		const gate = new Promise<void>(resolve => { release = resolve })
		let writes = 0
		a.register({ name: SkycodeDefaultTool.FILE_NEW, getDescription: () => "write", execute: async () => { await gate; return "A" } })
		b.register({ name: SkycodeDefaultTool.APPLY_PATCH, getDescription: () => "patch", execute: async () => { writes++; return "B" } })
		b.register({ name: SkycodeDefaultTool.FILE_READ, getDescription: () => "read", execute: async () => "read" })
		const first = a.execute(config(), block(SkycodeDefaultTool.FILE_NEW))
		try {
			await assert.rejects(b.execute(config(), block(SkycodeDefaultTool.APPLY_PATCH)), /Another file edit/)
			assert.equal(writes, 0)
			assert.equal(await b.execute(config(), block(SkycodeDefaultTool.FILE_READ)), "read")
		} finally { release(); await first }
		assert.equal(await b.execute(config(), block(SkycodeDefaultTool.APPLY_PATCH)), "B")
		assert.equal(writes, 1)
	})

	it("releases the mutation guard on errors and rejects aborted work", async () => {
		const a = new ToolExecutorCoordinator()
		let calls = 0
		a.register({ name: SkycodeDefaultTool.FILE_EDIT, getDescription: () => "edit", execute: async () => {
			if (++calls === 1) throw new Error("failure")
			return "ok"
		} })
		await assert.rejects(a.execute(config(), block(SkycodeDefaultTool.FILE_EDIT)), /failure/)
		const cancelled = config()
		cancelled.taskState.abort = true
		await assert.rejects(a.execute(cancelled, block(SkycodeDefaultTool.FILE_EDIT)), /aborted/)
		assert.equal(await a.execute(config(), block(SkycodeDefaultTool.FILE_EDIT)), "ok")
		assert.equal(calls, 2)
	})
})
