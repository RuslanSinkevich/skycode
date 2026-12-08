import { z } from "zod"
import type { ApiLoadSnapshot } from "@/core/session/ApiSlotLimiter"
import type { ExternalAgentTasks } from "@/services/external-access/ExternalAgentTasks"

const jobId = z.string().uuid()
const sessionId = z.string().regex(/^external_[a-f0-9-]{36}$/)
const prompt = z.string().trim().min(1).max(4096)
const request = z.object({
	type: z.literal("agent_request"),
	id: z.string().uuid(),
	action: z.enum(["start", "status", "cancel", "continue", "sessions", "events", "info", "diagnostics", "close_session", "close_completed_sessions"]),
	prompt: prompt.optional(),
	jobId: jobId.optional(),
	sessionId: sessionId.optional(),
}).strict()

/** Restricted external task protocol; does not expose the owner ProtoBus or approve commands. */
export async function dispatchAgentRequest(tasks: ExternalAgentTasks, value: unknown, info?: { workspace: string; host: "standalone" | "embedded"; instanceId: string; diagnostics?: boolean; trustedSession?: boolean; llmLoad?: ApiLoadSnapshot }, getLogs?: (since: number, until: number) => unknown) {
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
