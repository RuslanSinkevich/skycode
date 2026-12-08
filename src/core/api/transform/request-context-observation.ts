import { estimateContextBreakdown, estimateTokens } from "../../context/context-management/contextBreakdown"
import type { SkycodeStorageMessage } from "@/shared/messages/content"

/** Estimated input categories before provider conversion; wire size and usage are separate measurements. */
export type RequestContextObservation = {
	systemEst: number
	toolsEst: number
	filesEst: number
	editsEst: number
	commandsEst: number
	environmentEst: number
	conversationEst: number
	otherEst: number
	historyMessages: number
	wireMessages: number
	wireChars: number
	promptTokens?: number
	completionTokens?: number
	cacheHitTokens?: number
	cacheMissTokens?: number
}

export function measureRequestContext(
	systemPrompt: string,
	messages: SkycodeStorageMessage[],
	wireMessages: readonly unknown[],
	tools: unknown,
): RequestContextObservation {
	const breakdown = Object.fromEntries(estimateContextBreakdown({ messages }).map(item => [item.category, item.tokens]))
	return {
		systemEst: Math.round(estimateTokens(systemPrompt)),
		toolsEst: Math.round(estimateTokens(JSON.stringify(tools) ?? "")),
		filesEst: breakdown.files ?? 0,
		editsEst: breakdown.edits ?? 0,
		commandsEst: breakdown.commands ?? 0,
		environmentEst: breakdown.environment ?? 0,
		conversationEst: breakdown.conversation ?? 0,
		otherEst: breakdown.other ?? 0,
		historyMessages: messages.length,
		wireMessages: wireMessages.length,
		wireChars: JSON.stringify(wireMessages).length,
	}
}

/** Read the provider's raw counters, without reinterpreting cache misses as extra tokens. */
export function observeRequestUsage(context: RequestContextObservation, usage: unknown): void {
	if (!usage || typeof usage !== "object") return
	const value = usage as {
		prompt_tokens?: unknown
		completion_tokens?: unknown
		prompt_tokens_details?: { cached_tokens?: unknown }
		prompt_cache_hit_tokens?: unknown
		prompt_cache_miss_tokens?: unknown
	}
	const assign = (key: "promptTokens" | "completionTokens" | "cacheHitTokens" | "cacheMissTokens", n: unknown) => {
		if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) context[key] = n
	}
	assign("promptTokens", value.prompt_tokens)
	assign("completionTokens", value.completion_tokens)
	assign("cacheHitTokens", value.prompt_tokens_details?.cached_tokens ?? value.prompt_cache_hit_tokens)
	assign("cacheMissTokens", value.prompt_cache_miss_tokens)
}
