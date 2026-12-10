import type { RequestContextObservation } from "./request-context-observation"

/** Numeric-only evidence at the OpenAI-compatible adapter boundary. */
export type StreamFinish = "stop" | "length" | "tool_calls" | "content_filter" | "function_call" | "other" | "missing"
export type StreamObservation = {
	/** Local correlation identifier, not a provider response ID. */
	requestId?: string
	finish: StreamFinish
	chunks: number
	rawText: number
	rawReasoning: number
	rawToolDeltas: number
	text: number
	reasoning: number
	toolDeltas: number
	context?: RequestContextObservation
}

export class StreamObservationCounter {
	private state: StreamObservation = { finish: "missing", chunks: 0, rawText: 0, rawReasoning: 0, rawToolDeltas: 0, text: 0, reasoning: 0, toolDeltas: 0 }

	raw(choice: { delta?: unknown; finish_reason?: unknown } | undefined): void {
		this.state.chunks++
		const finish = choice?.finish_reason
		if (typeof finish === "string") {
			this.state.finish = finish === "stop" || finish === "length" || finish === "tool_calls" || finish === "content_filter" || finish === "function_call" ? finish : "other"
		}
		const delta = choice?.delta as { content?: unknown; reasoning_content?: unknown; tool_calls?: unknown } | undefined
		if (typeof delta?.content === "string") this.state.rawText += delta.content.length
		if (typeof delta?.reasoning_content === "string") this.state.rawReasoning += delta.reasoning_content.length
		if (Array.isArray(delta?.tool_calls)) this.state.rawToolDeltas += delta.tool_calls.length
	}

	emitted(kind: "text" | "reasoning" | "toolDeltas", amount = 1): void {
		if (Number.isSafeInteger(amount) && amount >= 0) this.state[kind] += amount
	}

	completed(context: RequestContextObservation): StreamObservation {
		return { ...this.state, context: { ...context } }
	}

	anomaly(): StreamObservation | undefined {
		if (this.state.finish === "length" || this.state.finish === "content_filter" ||
			(this.state.text === 0 && this.state.toolDeltas === 0)) return { ...this.state }
		return undefined
	}
}
