import { expect } from "chai"
import { describe, it } from "mocha"
import { ToolCallProcessor } from "../tool-call-processor"
import { StreamResponseHandler } from "@core/task/StreamResponseHandler"
import { ToolResultUtils } from "@core/task/tools/utils/ToolResultUtils"
import { convertToOpenAiMessages } from "../openai-format"

describe("Chat Completions native tool correlation", () => {
	it("preserves call IDs through streaming, execution results and the next request", () => {
		const processor = new ToolCallProcessor()
		const handler = new StreamResponseHandler().getHandlers().toolUseHandler
		const mapping = new Map<string, string>()
		const deltas = [
			[{ index: 0, id: "call_read", function: { name: "read_file", arguments: "" } }],
			[{ index: 0, function: { arguments: '{"path":' } }],
			[{ index: 0, function: { arguments: '"AGENTS.md"}' } }],
		]
		for (const delta of deltas) {
			for (const chunk of processor.processToolCallDeltas(delta)) {
				const call = chunk.tool_call
				expect(call.call_id).to.equal("call_read")
				expect(call.function.id).to.equal("call_read")
				handler.processToolUseDelta({
					type: "tool_use", id: call.function.id, name: call.function.name, input: call.function.arguments,
				}, call.call_id)
				if (call.function.id && call.call_id) mapping.set(call.call_id, call.function.id)
			}
		}
		const blocks = handler.getPartialToolUsesAsContent()
		expect(blocks).to.have.length(1)
		const results: any[] = []
		ToolResultUtils.pushToolResult("file-content", { ...blocks[0], partial: false }, results, () => "read_file", undefined, mapping)
		expect(results).to.have.length(1)
		expect(results[0]).to.include({ type: "tool_result", tool_use_id: "call_read" })
		const messages = convertToOpenAiMessages([
			{ role: "assistant", content: handler.getAllFinalizedToolUses() },
			{ role: "user", content: results },
		])
		expect(messages[0]).to.deep.include({ tool_calls: [{ id: "call_read", type: "function", function: { name: "read_file", arguments: '{"path":"AGENTS.md"}' } }] })
		expect(messages[1]).to.include({ role: "tool", tool_call_id: "call_read" })
		expect(messages[1].content).to.include("file-content")
	})
	it("keeps interleaved calls independent and clears state on reset", () => {
		const processor = new ToolCallProcessor()
		const chunks = [
			...processor.processToolCallDeltas([
				{ index: 0, id: "call_a", function: { name: "read_file", arguments: '{"path":' } },
				{ index: 1, id: "call_b", function: { name: "execute_command", arguments: '{"command":' } },
			]),
			...processor.processToolCallDeltas([
				{ index: 0, function: { arguments: '"a"}' } },
				{ index: 1, function: { arguments: '"git status"}' } },
			]),
		]
		expect(chunks.map(c => [c.tool_call.call_id, c.tool_call.function.id, c.tool_call.function.name])).to.deep.equal([
			["call_a", "call_a", "read_file"], ["call_b", "call_b", "execute_command"],
			["call_a", "call_a", "read_file"], ["call_b", "call_b", "execute_command"],
		])
		processor.reset()
		expect([...processor.processToolCallDeltas([{ index: 0, function: { arguments: "{}" } }])]).to.have.length(0)
	})
})
