import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { StreamResponseHandler } from "../StreamResponseHandler"
import { ToolDiagnostics } from "../toolDiagnostics"
import { ToolRecoveryTracker } from "../toolRecovery"

describe("Task-local tool diagnostics", () => {
	it("accepts only allowlisted metadata and never emits arbitrary arguments", () => {
		const diagnostics = new ToolDiagnostics()
		diagnostics.record("validation", "missing-param", { tool: "read_file", param: "path", request: 5, mistakes: 2 })
		diagnostics.record("validation", "unknown-tool", { tool: "private arbitrary text", param: "private value" })
		assert.match(diagnostics.snapshot()[0].text, /stage=validation code=missing-param tool=read_file param=path request=5 mistakes=2/)
		assert.match(diagnostics.snapshot()[1].text, /tool=unknown param=unknown/)
		assert.doesNotMatch(JSON.stringify(diagnostics.snapshot()), /private/)
		assert.equal(diagnostics.snapshot()[0].kind, "text")
	})
	it("keeps bounded independent observations across tasks", () => {
		const a = new ToolDiagnostics()
		const b = new ToolDiagnostics()
		for (let i = 0; i < 80; i++) a.record("recovery", "no-tool", { request: i })
		assert.equal(a.snapshot().length, 64)
		assert.match(a.snapshot()[0].text, /request=16/)
		assert.equal(b.snapshot().length, 0)
		a.snapshot()[0].text = "changed"
		assert.notEqual(a.snapshot()[0].text, "changed")
		assert.equal(a.snapshot(Date.now() + 10000).length, 0)
	})
	it("reports invalid final JSON once, not ordinary streaming fragments", () => {
		const diagnostics = new ToolDiagnostics()
		const stream = new StreamResponseHandler(diagnostics, () => ({ request: 3 }))
		const { toolUseHandler: handler } = stream.getHandlers()
		handler.processToolUseDelta({ type: "tool_use", id: "private-call", name: "write_to_file", input: '{"path":"private-file",' })
		handler.getPartialToolUsesAsContent()
		assert.equal(diagnostics.snapshot().length, 0)
		handler.getAllFinalizedToolUses()
		handler.getAllFinalizedToolUses()
		assert.equal(diagnostics.snapshot().length, 1)
		assert.match(diagnostics.snapshot()[0].text, /stage=native-parse code=invalid-json tool=write_to_file protocol=native request=3/)
		assert.doesNotMatch(diagnostics.snapshot()[0].text, /private/)
		stream.reset()
		const next = stream.getHandlers().toolUseHandler
		next.processToolUseDelta({ type: "tool_use", id: "ok", name: "read_file", input: '{"path":' })
		next.processToolUseDelta({ type: "tool_use", id: "ok", input: '"file.ts"}' })
		next.getAllFinalizedToolUses()
		assert.equal(diagnostics.snapshot().length, 1)
	})
	it("records missing native metadata and non-object arguments", () => {
		const diagnostics = new ToolDiagnostics()
		const handler = new StreamResponseHandler(diagnostics).getHandlers().toolUseHandler
		handler.processToolUseDelta({ type: "tool_use", name: "read_file" })
		handler.processToolUseDelta({ type: "tool_use", id: "name" })
		handler.processToolUseDelta({ type: "tool_use", id: "array", name: "read_file", input: "[]" })
		handler.processToolUseDelta({ type: "tool_use", id: "empty", name: "read_file" })
		handler.getAllFinalizedToolUses()
		assert.deepEqual(diagnostics.snapshot().map(event => event.text.match(/code=([^ ]+)/)?.[1]), ["missing-id", "missing-name", "non-object", "no-arguments"])
	})
	it("reports the recovery category and count without including the target or original error", () => {
		const tracker = new ToolRecoveryTracker()
		const observations: unknown[] = []
		const report = (kind: string, count: number) => observations.push([kind, count])
		const error = "The tool execution failed with the following error:\n<error>\nMissing value for required parameter 'path'\n</error>"
		tracker.enrich(error, "read_file", "private-file", false, report)
		tracker.enrich(error, "read_file", "private-file", false, report)
		assert.deepEqual(observations, [["missing", 1], ["missing", 2]])
	})
})
