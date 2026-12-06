import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { type AgentStatusInput, deriveExternalAgentStatus } from "./agentStatus"

const base: AgentStatusInput = { owned: true, aborted: false, queued: false, messages: [] }

describe("deriveExternalAgentStatus", () => {
	it("does not mistake partial completion or a result before the completion ask for success", () => {
		assert.equal(deriveExternalAgentStatus({ ...base, messages: [{ type: "say", say: "completion_result", text: "partial", partial: true }] }).status, "running")
		assert.equal(deriveExternalAgentStatus({ ...base, messages: [{ type: "say", say: "completion_result", text: "waiting for hooks" }] }).status, "running")
	})
	it("returns the first completed receipt, not local feedback or raw tool output", () => {
		const result = deriveExternalAgentStatus({ ...base, messages: [
			{ type: "say", say: "tool", text: "private raw tool output" },
			{ type: "say", say: "completion_result", text: "first result" },
			{ type: "ask", ask: "completion_result" },
			{ type: "say", say: "user_feedback", text: "new conversation" },
			{ type: "say", say: "completion_result", text: "second result" },
			{ type: "ask", ask: "completion_result" },
		] })
		assert.deepEqual(result, { status: "completed", result: "first result", resultTruncated: false })
	})
	it("does not export content from a replaced or aborted session", () => {
		const messages: AgentStatusInput["messages"] = [{ type: "say", say: "completion_result", text: "secret" }, { type: "ask", ask: "completion_result" }]
		assert.deepEqual(deriveExternalAgentStatus({ ...base, owned: false, messages }), { status: "stopped" })
		assert.deepEqual(deriveExternalAgentStatus({ ...base, aborted: true, messages }), { status: "stopped" })
	})
	it("reports local approvals by type without revealing approval contents", () => {
		assert.deepEqual(deriveExternalAgentStatus({ ...base, messages: [{ type: "ask", ask: "command", text: "private command" }] }), { status: "awaiting_user", awaiting: "command" })
		assert.equal(deriveExternalAgentStatus({ ...base, queued: true }).status, "queued")
		assert.equal(deriveExternalAgentStatus({ ...base, settled: "resolved" }).status, "stopped")
		assert.equal(deriveExternalAgentStatus({ ...base, settled: "rejected" }).status, "failed")
	})
	it("bounds final results without splitting a multibyte character", () => {
		const text = "x".repeat(128 * 1024 - 1) + "é"
		const result = deriveExternalAgentStatus({ ...base, messages: [{ type: "say", say: "completion_result", text }, { type: "ask", ask: "completion_result" }] })
		assert.equal(result.resultTruncated, true)
		assert.equal(Buffer.byteLength(result.result ?? ""), 128 * 1024 - 1)
	})
	it("returns a plain-text completion from the latest model request instead of an empty receipt", () => {
		const result = deriveExternalAgentStatus({ ...base, messages: [
			{ type: "say", say: "text", text: "initial user prompt" },
			{ type: "say", say: "api_req_started", text: "private metrics" },
			{ type: "say", say: "text", text: "Earlier progress" },
			{ type: "say", say: "tool", text: "private tool output" },
			{ type: "say", say: "api_req_started" },
			{ type: "say", say: "text", text: "Final reply" },
			{ type: "say", say: "text", text: "More detail" },
			{ type: "say", say: "reasoning", text: "not a visible answer" },
			{ type: "ask", ask: "completion_result", text: "" },
		] })
		assert.deepEqual(result, { status: "completed", result: "Final reply\n\nMore detail", resultTruncated: false })
	})
	it("never falls back to the initial prompt, previous request, or a partial model reply", () => {
		const result = deriveExternalAgentStatus({ ...base, messages: [
			{ type: "say", say: "text", text: "private prompt" },
			{ type: "say", say: "api_req_started" },
			{ type: "say", say: "completion_result", text: "old completion" },
			{ type: "say", say: "api_req_started" },
			{ type: "say", say: "text", text: "partial", partial: true },
			{ type: "ask", ask: "completion_result" },
		] })
		assert.deepEqual(result, { status: "completed", result: "", resultTruncated: false })
	})
})
