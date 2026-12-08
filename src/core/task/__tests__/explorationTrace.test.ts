import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { StreamObservationCounter } from "../../api/transform/stream-observation"
import { ExplorationTrace, explorationOutcome } from "../explorationTrace"

describe("Exploration diagnostics", () => {
	it("distinguishes missing evidence from useful tool results", () => {
		assert.equal(explorationOutcome("search_files", "[Guardrail] Your search is too broad for the workspace root."), "guard-blocked")
		assert.equal(explorationOutcome("search_files", "[Guardrail] Applied safe file pattern\n\n[SEARCH FAILED] private"), "search-failed-or-partial")
		assert.equal(explorationOutcome("search_files", "Found 0 results."), "no-matches")
		assert.equal(explorationOutcome("read_file", "[File unchanged since you read it earlier in this conversation (12 lines).]"), "cached-reference")
		assert.equal(explorationOutcome("read_file", "  1|private code\n[File has 30 lines; showing 1-10. Continue at start_line=11]"), "partial-read")
		assert.equal(explorationOutcome("read_file", "File has 30 lines; start_line 31 is beyond the end."), "invalid-range")
		assert.equal(explorationOutcome("read_symbol", 'Symbol "private" not found in file. Symbols in this file: other'), "symbol-missing-or-partial")
	})
	it("correlates targets, exact calls and repeated results without exporting contents", () => {
		const trace = new ExplorationTrace()
		const run = (tool: string, params: Record<string, unknown>, result: string, request: number) =>
			trace.observe({ tool, params, result, request, elapsedMs: 12 })
		run("read_file", { path: "private.ts", task_progress: "first" }, "private content", 1)
		run("read_file", { path: "private.ts", task_progress: "second" }, "private content", 2)
		run("read_symbol", { path: "private.ts", symbol: "secret" }, "different", 3)
		assert.equal(run("write_to_file", { path: "private.ts" }, "done", 4), false)
		run("read_file", { path: "other.ts" }, "other", 5)
		const events = trace.snapshot()
		assert.equal(events.length, 4)
		assert.match(events[1].text, /target=1 targetReads=2 sameCall=2 sameResult=2 resultChars=15/)
		assert.match(events[2].text, /target=1 targetReads=3 sameCall=1/)
		assert.match(events[3].text, /target=2.*totalCalls=4 streak=1/)
		assert.doesNotMatch(JSON.stringify(events), /private|secret|other\.ts/)
		assert.equal(new ExplorationTrace().snapshot().length, 0)
	})
	it("distinguishes reasoning-only output from adapter loss", () => {
		const counter = new StreamObservationCounter()
		counter.raw({ delta: { reasoning_content: "private reasoning" }, finish_reason: "length" })
		counter.emitted("reasoning", 17)
		const anomaly = counter.anomaly()!
		assert.equal(anomaly.finish, "length")
		assert.equal(anomaly.rawText, 0)
		assert.equal(anomaly.rawReasoning, 17)
		assert.equal(anomaly.text, 0)
		const trace = new ExplorationTrace()
		trace.stream(3, anomaly)
		assert.match(trace.snapshot()[0].text, /finish=length.*rawText=0 rawReasoning=17.*text=0 reasoning=17/)
		assert.doesNotMatch(trace.snapshot()[0].text, /private reasoning/)
		const dropped = new StreamObservationCounter()
		dropped.raw({ delta: { content: "answer" }, finish_reason: "stop" })
		assert.equal(dropped.anomaly()?.rawText, 6)
		assert.equal(dropped.anomaly()?.text, 0)
		dropped.emitted("text", 6)
		assert.equal(dropped.anomaly(), undefined)
	})
})
