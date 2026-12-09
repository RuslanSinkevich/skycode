// [SKYCODE] Тесты живут рядом с модулем; этот ре-экспорт нужен, чтобы их подхватывал сбор `__tests__`.
import "../../services/external-access/ExternalAgentTasks.test"

import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { describe, it } from "mocha"
import { dispatchAgentRequest } from "../AgentRpcConnection"
import type { ExternalAgentTasks } from "../../services/external-access/ExternalAgentTasks"

describe("MCP v2 delegated approval boundary", () => {
	const jobId = randomUUID()
	const approvalId = "a".repeat(64)
	const info = { workspace: "/fixture", host: "embedded" as const, instanceId: "fixture", delegatedApprovals: true }
	const request = { type: "agent_request", id: randomUUID(), action: "decide_approval", jobId, approvalId, decision: "approve" }
	function fixture(overrides: Record<string, unknown> = {}) {
		let calls = 0
		let pending = true
		const approval = { id: approvalId, type: "command", requiredApprover: "external_controller", canApprove: true, detail: "node -e 1", ...overrides }
		const tasks = {
			get: (id: string) => id === jobId ? { id, approval: pending ? approval : undefined } : undefined,
			decideApproval: (id: string, gate: string) => {
				calls++
				if (id !== jobId || gate !== approvalId || !pending) return false
				pending = false
				return true
			},
		} as unknown as ExternalAgentTasks
		return { tasks, calls: () => calls }
	}
	it("never delegates with the local grant absent", async () => {
		const { tasks, calls } = fixture()
		assert.ok((await dispatchAgentRequest(tasks, request, { ...info, delegatedApprovals: false })).error)
		assert.equal(calls(), 0)
	})
	it("accepts exactly one matching pending command and rejects a replay", async () => {
		const { tasks, calls } = fixture()
		const accepted = await dispatchAgentRequest(tasks, request, info)
		assert.ok("result" in accepted && accepted.result)
		assert.ok((await dispatchAgentRequest(tasks, request, info)).error)
		assert.equal(calls(), 1)
	})
	it("rejects a different job, approval ID, local-only approval and missing detail", async () => {
		const { tasks, calls } = fixture()
		assert.ok((await dispatchAgentRequest(tasks, { ...request, jobId: randomUUID() }, info)).error)
		assert.ok((await dispatchAgentRequest(tasks, { ...request, approvalId: "b".repeat(64) }, info)).error)
		assert.equal(calls(), 0)
		for (const override of [{ requiredApprover: "local_user" }, { type: "tool" }, { canApprove: false }, { detail: undefined }]) {
			const blocked = fixture(override)
			assert.ok((await dispatchAgentRequest(blocked.tasks, request, info)).error)
			assert.equal(blocked.calls(), 0)
		}
	})
})
