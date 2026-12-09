import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { BROWSER_TRANSPORT_DIAGNOSTICS, classifyDiagnostic, diagnosticMessages, lastReportedContextUsage, sanitizeDiagnosticText } from "../EngineDiagnostics"

describe("Engine diagnostics", () => {
	it("reports numeric last-request usage, not the next request or raw prompt", () => {
		const limits = { contextWindow: 128000, autoCompactThresholdTokens: 96000 }
		const msg = (ts: number, info: object) => ({ ts, type: "say", say: "api_req_started", text: JSON.stringify(info) })
		const valid = msg(10, { tokensIn: 5000, tokensOut: 200, cacheWrites: 100, cacheReads: 50, request: "private prompt" })
		const messages = [valid, msg(11, { tokensIn: 3000 }), msg(12, { tokensIn: 1, tokensOut: 0, cacheWrites: 0, cacheReads: 0, cancelReason: "cancelled" }),
			msg(13, { tokensIn: -1, tokensOut: 0, cacheWrites: 0, cacheReads: 0 })]
		assert.deepEqual(lastReportedContextUsage(messages, limits), {
			source: "last-reported-request", requestTimestamp: 10, tokensUsed: 5350, ...limits,
		})
		assert.equal(lastReportedContextUsage(messages.slice(1), limits), undefined)
		assert.equal(lastReportedContextUsage([valid], { ...limits, contextWindow: 0 }), undefined)
		assert.equal(lastReportedContextUsage([{ ...valid, partial: true }], limits), undefined)
		assert.equal(lastReportedContextUsage([{ ...valid, text: "invalid JSON" }], limits), undefined)
	})
	it("preserves fixed browser transport categories without exporting peer-supplied details", () => {
		for (const category of BROWSER_TRANSPORT_DIAGNOSTICS) assert.equal(classifyDiagnostic(category), category)
		assert.equal(classifyDiagnostic("Browser WebSocket: abnormal closure private peer text"), "Other error (raw details withheld)")
	})
	it("classifies provider errors without returning raw input", () => {
		assert.equal(classifyDiagnostic("401 unauthorized example"), "Provider authentication failed or missing credentials")
		assert.equal(classifyDiagnostic("EPERM rename C:/private/state.json"), "Filesystem rename denied or busy (atomic write)")
		assert.equal(classifyDiagnostic("unrecognized raw response"), "Other error (raw details withheld)")
	})
	it("distinguishes an ended empty response from a transport failure without assigning blame", () => {
		const reason = "No assistant message was received. Would you like to retry the request?"
		const label = "Response ended without usable assistant output"
		assert.equal(classifyDiagnostic("Invalid API Response: The provider returned an empty or unparsable response. (Request ID: private-id)"), label)
		assert.deepEqual(diagnosticMessages([{
			ts: 10, type: "say", say: "error_retry", text: JSON.stringify({ attempt: 1, errorMessage: reason, extra: "private data" }),
		}]), [{ ts: 10, kind: "error_retry", text: label }])
		assert.equal(classifyDiagnostic("ECONNRESET"), "Network connection failed")
	})
	it("distinguishes missing ripgrep from incomplete search and timeouts", () => {
		assert.equal(classifyDiagnostic("Could not find binary rg at: private path"), "Ripgrep binary unavailable")
		assert.equal(classifyDiagnostic("ripgrep process error: spawn rg ENOENT"), "Ripgrep binary unavailable")
		assert.equal(classifyDiagnostic("ripgrep stopped early; results may be incomplete"), "Search results incomplete (ripgrep stopped early)")
		assert.equal(classifyDiagnostic("'rg' exited with code 2"), "Search results incomplete (ripgrep stopped early)")
		assert.equal(classifyDiagnostic("'rg' timed out and was killed"), "Operation timed out")
		assert.equal(classifyDiagnostic("ripgrep process error: spawn rg EACCES"), "Search failed (ripgrep error)")
	})
	it("filters sensitive lines and URLs in visible assistant text", () => {
		const raw = ["credential", "example marker"].join(" ") + "\nhttps://example.com/private\n" + "a".repeat(64)
		const safe = sanitizeDiagnosticText(raw)
		assert.ok(!safe.includes("example marker"))
		assert.ok(!safe.includes("example.com"))
		assert.ok(!safe.includes("a".repeat(64)))
	})
	it("excludes reasoning, tool payloads, partial output and user feedback", () => {
		const messages = [
			{ts:1,type:"say",say:"reasoning",text:"private reasoning"},
			{ts:2,type:"say",say:"tool",text:"file data"},
			{ts:3,type:"say",say:"text",text:"partial output",partial:true},
			{ts:4,type:"say",say:"user_feedback",text:"private input"},
			{ts:5,type:"say",say:"text",text:"Inspecting storage"},
			{ts:6,type:"ask",ask:"api_req_failed",text:"401 private provider response"},
		]
		assert.deepEqual(diagnosticMessages(messages), [
			{ts:5,kind:"text",text:"Inspecting storage"},
			{ts:6,kind:"api_req_failed",text:"Provider authentication failed or missing credentials"},
		])
	})
})
