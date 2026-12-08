import type { AgentSnapshot } from "./ExternalAgentTasks"

export interface AgentMessage {
	type: "ask" | "say"
	ask?: string
	say?: string
	text?: string
	partial?: boolean
}
export interface AgentStatusInput {
	owned: boolean
	aborted: boolean
	queued: boolean
	messages: ReadonlyArray<AgentMessage>
	settled?: "resolved" | "rejected"
}
const MAX_RESULT_BYTES = 128 * 1024

function boundedResult(text: string): Pick<AgentSnapshot, "result" | "resultTruncated"> {
	const buffer = Buffer.from(text, "utf8")
	if (buffer.length <= MAX_RESULT_BYTES) return { result: text, resultTruncated: false }
	let end = MAX_RESULT_BYTES
	while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--
	return { result: buffer.subarray(0, end).toString("utf8"), resultTruncated: true }
}

/** Distinguish a conversational reply from an explicit attempt_completion receipt. */
export function completionReceiptKind(messages: ReadonlyArray<AgentMessage>): "explicit" | "plain" | undefined {
	let explicit = false
	for (const message of messages) {
		if (message.partial) continue
		if (message.type === "say" && (message.say === "api_req_started" || message.say === "user_feedback")) explicit = false
		if (message.type === "say" && message.say === "completion_result" && message.text?.trim()) explicit = true
		if (message.type === "ask" && message.ask === "completion_result") return explicit ? "explicit" : "plain"
	}
	return undefined
}

/** Export only the first completed result, never raw messages, tool logs or unrelated tabs. */
export function deriveExternalAgentStatus(input: AgentStatusInput): AgentSnapshot {
	if (!input.owned || input.aborted) return { status: "stopped" }
	let lastCompletionText: string | undefined
	let inModelRequest = false
	let replyText: string[] = []
	for (const message of input.messages) {
		if (message.partial) continue
		if (message.type === "say" && message.say === "api_req_started") {
			inModelRequest = true
			lastCompletionText = undefined
			replyText = []
		}
		if (message.type === "say" && message.say === "user_feedback") {
			inModelRequest = false
			lastCompletionText = undefined
			replyText = []
		}
		if (message.type === "say" && message.say === "completion_result") lastCompletionText = message.text
		if (inModelRequest && message.type === "say" && message.say === "text" && message.text) {
			replyText.push(message.text)
		}
		if (message.type === "ask" && message.ask === "completion_result") {
			// A plain model reply also uses the empty completion_result ask, without a completion say.
			// Only use visible text in the current model request; never echo the initial user prompt or tool payloads.
			return { status: "completed", ...boundedResult(lastCompletionText ?? (message.text || replyText.join("\n\n"))) }
		}
	}
	if (input.settled === "rejected") return { status: "failed", error: "Agent execution failed; inspect the local task" }
	if (input.settled === "resolved") return { status: "stopped", error: "Agent ended without a completion receipt" }
	if (input.queued) return { status: "queued" }
	const last = input.messages.at(-1)
	if (last?.type === "ask" && !last.partial && last.ask) {
		if (last.ask === "resume_task" || last.ask === "resume_completed_task") return { status: "stopped" }
		if (last.ask !== "command_output") return { status: "awaiting_user", awaiting: last.ask }
	}
	return { status: "running" }
}
