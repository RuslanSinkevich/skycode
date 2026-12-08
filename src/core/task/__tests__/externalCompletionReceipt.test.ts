import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { completionReceiptKind, deriveExternalAgentStatus } from "../../../services/external-access/agentStatus"

describe("External explicit completion receipts", () => {
	const plain = [
		{ type: "say", say: "api_req_started" },
		{ type: "say", say: "text", text: "I will inspect the file." },
		{ type: "ask", ask: "completion_result", text: "" },
	] as const
	it("distinguishes a plain reply without changing normal chat status derivation", () => {
		assert.equal(completionReceiptKind(plain), "plain")
		assert.equal(deriveExternalAgentStatus({ owned: true, aborted: false, queued: false, messages: plain }).status, "completed")
	})
	it("requires a completed explicit result in the current request", () => {
		assert.equal(completionReceiptKind([
			{ type: "say", say: "completion_result", text: "old result" },
			...plain,
		]), "plain")
		assert.equal(completionReceiptKind([
			{ type: "say", say: "completion_result", text: "partial", partial: true },
			{ type: "ask", ask: "completion_result" },
		]), "plain")
		assert.equal(completionReceiptKind([
			{ type: "say", say: "api_req_started" },
			{ type: "say", say: "completion_result", text: "Verified result" },
			{ type: "ask", ask: "completion_result" },
		]), "explicit")
	})
})
