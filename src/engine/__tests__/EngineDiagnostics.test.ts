import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { classifyDiagnostic, diagnosticMessages, sanitizeDiagnosticText } from "../EngineDiagnostics"

describe("Engine diagnostics", () => {
	it("classifies provider errors without returning raw input", () => {
		assert.equal(classifyDiagnostic("401 unauthorized example"), "Provider authentication failed or missing credentials")
		assert.equal(classifyDiagnostic("EPERM rename C:/private/state.json"), "Filesystem rename denied or busy (atomic write)")
		assert.equal(classifyDiagnostic("unrecognized raw response"), "Other error (raw details withheld)")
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
