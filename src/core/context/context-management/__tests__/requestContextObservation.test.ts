import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { measureRequestContext, observeRequestUsage } from "../../../api/transform/request-context-observation"
import { StreamObservationCounter } from "../../../api/transform/stream-observation"
import { ExplorationTrace } from "../../../task/explorationTrace"
import type { SkycodeStorageMessage } from "@/shared/messages/content"

describe("Request context observations", () => {
	it("separates prompt, tools, environment, file results and conversation without exporting content", () => {
		const messages = [
			{ role: "user", content: [{ type: "text", text: "<environment_details>private tree</environment_details>" }, { type: "text", text: "private task" }] },
			{ role: "assistant", content: [{ type: "text", text: "private plan" }] },
			{ role: "user", content: [{ type: "text", text: "[codebase search for 'private'] Result:\n" + "secret".repeat(100) }] },
		] as SkycodeStorageMessage[]
		const wire = [{ role: "user", content: "private converted request" }]
		const context = measureRequestContext("system private instruction", messages, wire, [{ name: "private tool" }])
		assert.ok(context.systemEst > 0)
		assert.ok(context.toolsEst > 0)
		assert.ok(context.environmentEst > 0)
		assert.ok(context.filesEst > context.conversationEst)
		assert.equal(context.historyMessages, 3)
		assert.equal(context.wireMessages, 1)
		assert.equal(context.wireChars, JSON.stringify(wire).length)
		assert.doesNotMatch(JSON.stringify(context), /private|secret/)
	})
	it("reports raw prompt/output/cache counters separately and preserves missing usage", () => {
		const context = measureRequestContext("s", [], [], undefined)
		assert.equal(context.promptTokens, undefined)
		observeRequestUsage(context, { prompt_tokens: 20000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 12000 }, prompt_cache_miss_tokens: 8000 })
		assert.equal(context.promptTokens, 20000)
		assert.equal(context.completionTokens, 500)
		assert.equal(context.cacheHitTokens, 12000)
		assert.equal(context.cacheMissTokens, 8000)
		observeRequestUsage(context, { prompt_tokens: -1, completion_tokens: NaN })
		assert.equal(context.promptTokens, 20000)
		assert.equal(context.completionTokens, 500)
	})
	it("exports a numeric context event on an ordinary completed stream", () => {
		const counter = new StreamObservationCounter()
		counter.raw({ delta: { content: "answer" }, finish_reason: "stop" })
		counter.emitted("text", 6)
		const context = measureRequestContext("private prompt", [], [], undefined)
		observeRequestUsage(context, { prompt_tokens: 1000, completion_tokens: 20 })
		const trace = new ExplorationTrace()
		trace.stream(1, counter.completed(context))
		assert.equal(trace.snapshot().length, 1)
		assert.match(trace.snapshot()[0].text, /stage=context code=request-breakdown request=1/)
		assert.match(trace.snapshot()[0].text, /promptTokens=1000 completionTokens=20/)
		assert.doesNotMatch(trace.snapshot()[0].text, /private|cacheMissTokens=/)
	})
})
