import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { Logger } from "@/shared/services/Logger"
import { LlmRateWindow, LlmRequestMetrics, observeLlmFetch } from "../llm-request-metrics"

describe("LLM request metrics", () => {
	it("counts actual attempts, observed usage and errors in a rolling minute", () => {
		let now = 1000
		const w = new LlmRateWindow(() => now)
		w.http(); w.http()
		w.finish("completed", false, 100, 20)
		w.finish("error", true)
		w.finish("interrupted", false)
		w.protocol(false); w.protocol(true)
		assert.deepEqual(w.snapshot(), { httpRpm60: 2, inputTpm60: 100, outputTpm60: 20, usageSamples60: 1,
			finished60: 2, interrupted60: 1, anomalies60: 1, anomalyPct60: 50, protocolSamples60: 2, malformed60: 1, malformedPct60: 50 })
		now += 60_000
		assert.equal(w.snapshot().httpRpm60, 0)
		assert.equal(w.snapshot().anomalyPct60, null)
	})
	it("logs each HTTP attempt without logging inputs and preserves the response", async () => {
		const lines: string[] = []
		const remove = Logger.observe((_level, line) => { if (line.startsWith("[LLM_METRICS]")) lines.push(line) })
		const response = new Response("private-response", { status: 200 })
		const wrapped = observeLlmFetch(async () => response)
		const m = new LlmRequestMetrics("test-model")
		try {
			assert.equal(await m.run(() => wrapped("https://private-endpoint", { body: "private-prompt", method: "POST" })), response)
			await m.run(() => wrapped("https://private-endpoint"))
			m.content()
			const obs = { finish: "stop" as const, chunks: 1, rawText: 5, rawReasoning: 0, rawToolDeltas: 0, text: 5, reasoning: 0, toolDeltas: 0 }
			m.finish("completed", obs)
			m.finish("completed", obs)
			const events = lines.map(line => JSON.parse(line.slice("[LLM_METRICS] ".length)))
			assert.equal(events.filter(e => e.event === "http_start").length, 2)
			assert.equal(events.filter(e => e.event === "end").length, 1)
			assert.equal(events.at(-1).httpAttempts, 2)
			assert.equal(events.at(-1).promptTokens, null)
			assert.doesNotMatch(lines.join("\n"), /private-/)
		} finally { remove() }
	})
})
