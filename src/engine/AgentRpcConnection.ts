import { z } from "zod"
import type { ExternalAgentTasks } from "@/services/external-access/ExternalAgentTasks"

const jobId = z.string().uuid()
const sessionId = z.string().regex(/^external_[a-f0-9-]{36}$/)
const prompt = z.string().trim().min(1).max(4096)
const request = z.object({
	type: z.literal("agent_request"),
	id: z.string().uuid(),
	action: z.enum(["start", "status", "cancel", "continue", "sessions", "events", "info", "diagnostics", "close_session", "close_completed_sessions", "decide_approval"]),
	prompt: prompt.optional(),
	jobId: jobId.optional(),
	sessionId: sessionId.optional(),
	approvalId: z.string().regex(/^[0-9a-f]{64}$/).optional(),
	decision: z.enum(["approve", "reject"]).optional(),
}).strict()

/** Restricted external task protocol; approvals require an explicit local grant. */
export async function dispatchAgentRequest(tasks: ExternalAgentTasks, value: unknown, info?: { workspace: string; host: "standalone" | "embedded"; instanceId: string; diagnostics?: boolean; trustedSession?: boolean; delegatedApprovals?: boolean }, getLogs?: (since: number, until: number) => unknown) {
	const parsed = request.safeParse(value)
	if (!parsed.success) return { type: "agent_response", error: "Invalid agent request" }
	const input = parsed.data
	const response = { type: "agent_response", id: input.id }
	// [SKYCODE] Закрытие вкладки может бросить внутреннюю ошибку cleanup — наружу отдаём только фиксированный текст.
	const CLOSE_ERROR = "External session close failed or unavailable"
	let closing = false
	try {
		let result: unknown
		switch (input.action) {
			case "info":
				result = info
				break
			case "start":
				if (!input.prompt) throw new Error("Prompt required")
				result = tasks.submit(input.prompt)
				break
			case "continue":
				if (!input.sessionId || !input.prompt) throw new Error("Session and prompt required")
				result = tasks.submit(input.prompt, input.sessionId)
				break
			case "status":
				if (input.jobId) result = tasks.get(input.jobId)
				break
			case "cancel":
				if (input.jobId) result = tasks.cancel(input.jobId)
				break
			case "decide_approval": {
				if (!info?.delegatedApprovals || !input.jobId || !input.approvalId || !input.decision)
					throw new Error("Delegated command approval is not enabled")
				const approval = tasks.get(input.jobId)?.approval
				if (!approval || approval.type !== "command" || approval.requiredApprover !== "external_controller" ||
					!approval.canApprove || approval.id !== input.approvalId || !approval.detail ||
					!tasks.decideApproval(input.jobId, input.approvalId, input.decision))
					throw new Error("Approval is not pending or not delegated")
				result = tasks.get(input.jobId)
				break
			}
			case "sessions":
				result = tasks.listSessions()
				break
			case "diagnostics": {
				const job = input.jobId && tasks.get(input.jobId)
				if (job) result = { messages: tasks.getDiagnostics(job.id) ?? [], logs: getLogs?.(job.createdAt, job.finishedAt ?? Date.now()) ?? [], logScope: "engine-wide" }
				break
			}
			case "events":
				if (input.jobId) result = tasks.getEvents(input.jobId)
				break
			case "close_session":
				closing = true
				if (!input.sessionId) throw new Error("Session required")
				result = await tasks.closeSession(input.sessionId)
				break
			case "close_completed_sessions":
				closing = true
				result = await tasks.closeCompletedSessions()
				break
		}
		if (result === undefined) return { ...response, error: closing ? CLOSE_ERROR : "Task not found" }
		return { ...response, result }
	} catch (error) {
		return { ...response, error: closing ? CLOSE_ERROR : error instanceof Error ? error.message : "Agent request failed" }
	}
}
