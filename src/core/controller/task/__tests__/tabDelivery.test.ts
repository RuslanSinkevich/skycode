import { strict as assert } from "assert"
import { describe, it } from "mocha"
import type { Controller } from "../.."
import { AskResponseRequest } from "@shared/proto/skycode/task"
import { askResponse } from "../askResponse"

describe("tab-bound message delivery", () => {
	it("delivers a retry once to its original task while another tab is active", async () => {
		let delivered = 0
		const task = {
			messageStateHandler: { getSkycodeMessages: () => [{ type: "ask", ts: 7 }] },
			handleWebviewAskResponse: async () => {
				delivered++
			},
		}
		const controller = {
			activeTask: undefined,
			sessionManager: { get: (id: string) => (id === "A" ? { task } : undefined) },
		} as unknown as Controller
		const request = AskResponseRequest.create({
			sessionId: "A",
			approvalId: "7",
			messageId: "a1",
			responseType: "messageResponse",
			text: "hello",
		})
		await Promise.all([askResponse(controller, request), askResponse(controller, request)])
		assert.equal(delivered, 1)
		await assert.rejects(askResponse(controller, { ...request, sessionId: "closed" }))
		await assert.rejects(askResponse(controller, { ...request, approvalId: "6", messageId: "stale" }))
		assert.equal(delivered, 1)
	})
})
