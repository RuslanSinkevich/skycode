import { estimateTokens } from "../context/context-management/contextBreakdown"

/**
 * Shared FIFO scheduler for model requests from all tasks in one Controller.
 * The budget is an estimate of tokens simultaneously in flight, not a provider TPM quota.
 */
export const MAX_CONCURRENT_API_REQUESTS = 1
const MAX_ALLOWED_API_REQUESTS = 3
export const DEFAULT_API_TOKEN_BUDGET = 128_000

export function resolveApiSlotLimit(value: string | undefined): number {
	return value === "2" ? 2 : value === "3" ? 3 : MAX_CONCURRENT_API_REQUESTS
}

export function resolveApiTokenBudget(value: string | undefined): number {
	if (!value || !/^[1-9][0-9]{0,6}$/.test(value)) return DEFAULT_API_TOKEN_BUDGET
	const parsed = Number(value)
	return parsed >= 16_000 && parsed <= 2_000_000 ? parsed : DEFAULT_API_TOKEN_BUDGET
}

/** Estimate the actual serialized request, without counting image base64 as text. */
export function estimateApiRequestTokens(systemPrompt: string, messages: readonly unknown[], tools: unknown, maxOutputTokens?: number): number {
	let imageTokens = 0
	const serialized = JSON.stringify(messages, function (key, value) {
		if (key === "data" && this?.type === "base64" && typeof value === "string") {
			imageTokens += 1024
			return ""
		}
		if (typeof value === "string" && value.startsWith("data:image/")) {
			imageTokens += 1024
			return ""
		}
		return value
	})
	const input = estimateTokens(systemPrompt) + estimateTokens(serialized ?? "") + estimateTokens(JSON.stringify(tools) ?? "")
	const output = typeof maxOutputTokens === "number" && Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0
		? maxOutputTokens : 8192
	return Math.max(1, Math.ceil(input * 1.2 + imageTokens + messages.length * 8 + output))
}

export interface ApiLoadSnapshot {
	activeRequests: number
	queuedRequests: number
	activeEstimatedTokens: number
	queuedEstimatedTokens: number
	tokenBudget: number
	currentLimit: number
	maxLimit: number
	adaptive: boolean
}

interface Waiter {
	ownerId: string
	tokens: number
	grant: () => void
}

interface ApiSlotOptions {
	tokenBudget?: number
	adaptive?: boolean
	now?: () => number
}

const RECOVERY_SUCCESSES = 4
const PRESSURE_COOLDOWN_MS = 30_000

/** Only overload / transport signals affect concurrency; auth and context errors do not. */
export function isApiPressure(error: unknown): boolean {
	if (!error || typeof error !== "object") return false
	const e = error as { status?: number; statusCode?: number; code?: string | number; name?: string; message?: string; cause?: { code?: string } }
	if (e.name === "AbortError" || e.name === "APIUserAbortError" || /aborted|cancelled|canceled/i.test(e.message ?? "")) return false
	const status = e.status ?? e.statusCode
	if (status !== undefined) return [429, 502, 503, 504, 529].includes(status)
	return [e.code, e.cause?.code].some(code => ["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"].includes(String(code)))
		|| /rate.limit|too many requests|overloaded|request timed out|connection error|socket hang up/i.test(e.message ?? "")
}

export class ApiSlotLimiter {
	private active = 0
	private activeTokens = 0
	private readonly queue: Waiter[] = []
	private readonly tokenBudget: number
	private readonly adaptive: boolean
	private readonly now: () => number
	private currentLimit: number
	private stableSuccesses = 0
	private recoverAfter = 0

	constructor(
		private readonly limit: number = resolveApiSlotLimit(process.env.SKYCODE_MAX_CONCURRENT_LLM_REQUESTS),
		options: ApiSlotOptions = {},
	) {
		if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ALLOWED_API_REQUESTS) {
			throw new RangeError(`ApiSlotLimiter: limit must be an integer 1..${MAX_ALLOWED_API_REQUESTS}, got ${limit}`)
		}
		this.tokenBudget = options.tokenBudget ?? resolveApiTokenBudget(process.env.SKYCODE_LLM_TOKEN_BUDGET)
		if (!Number.isSafeInteger(this.tokenBudget) || this.tokenBudget < 1) {
			throw new RangeError("ApiSlotLimiter: invalid token budget")
		}
		this.adaptive = limit > 1 && (options.adaptive ?? process.env.SKYCODE_ADAPTIVE_LLM_CONCURRENCY === "1")
		this.currentLimit = this.adaptive ? 1 : limit
		this.now = options.now ?? Date.now
	}

	/** A single oversized request runs alone so an estimate cannot deadlock the queue. */
	private canGrant(tokens: number): boolean {
		return this.active < this.currentLimit && (this.active === 0 || this.activeTokens + tokens <= this.tokenBudget)
	}

	/** Reserve one slot and its estimated input + output token weight. */
	acquire(ownerId: string, signal?: AbortSignal, estimatedTokens = 1): Promise<() => void> {
		if (signal?.aborted) return Promise.reject(new Error("ApiSlotLimiter: aborted"))
		if (!Number.isSafeInteger(estimatedTokens) || estimatedTokens < 1) {
			return Promise.reject(new RangeError("ApiSlotLimiter: invalid token estimate"))
		}
		if (this.queue.length === 0 && this.canGrant(estimatedTokens)) {
			return Promise.resolve(this.reserve(estimatedTokens))
		}
		return new Promise<() => void>((resolve, reject) => {
			const onAbort = () => {
				const idx = this.queue.indexOf(waiter)
				if (idx === -1) return
				this.queue.splice(idx, 1)
				reject(new Error("ApiSlotLimiter: aborted"))
				this.drain()
			}
			const waiter: Waiter = {
				ownerId,
				tokens: estimatedTokens,
				grant: () => {
					signal?.removeEventListener("abort", onAbort)
					resolve(this.reserve(estimatedTokens))
				},
			}
			signal?.addEventListener("abort", onAbort, { once: true })
			this.queue.push(waiter)
			this.drain()
		})
	}

	private drain(): void {
		while (this.queue.length && this.canGrant(this.queue[0].tokens)) {
			this.queue.shift()!.grant()
		}
	}

	private reserve(tokens: number): () => void {
		this.active++
		this.activeTokens += tokens
		let released = false
		return () => {
			if (released) return
			released = true
			this.active--
			this.activeTokens -= tokens
			this.drain()
		}
	}

	/** Decrease admission only; existing streams are never cancelled. */
	reportPressure(error: unknown): void {
		if (!this.adaptive || !isApiPressure(error)) return
		this.currentLimit = Math.max(1, this.currentLimit - 1)
		this.stableSuccesses = 0
		this.recoverAfter = this.now() + PRESSURE_COOLDOWN_MS
	}

	reportSuccess(): void {
		if (!this.adaptive || this.currentLimit >= this.limit || this.now() < this.recoverAfter) return
		if (++this.stableSuccesses < RECOVERY_SUCCESSES) return
		this.currentLimit++
		this.stableSuccesses = 0
		this.drain()
	}

	isQueued(ownerId: string): boolean {
		return this.queue.some(w => w.ownerId === ownerId)
	}

	get activeCount(): number { return this.active }
	get queuedCount(): number { return this.queue.length }

	snapshot(): ApiLoadSnapshot {
		return {
			activeRequests: this.active,
			queuedRequests: this.queue.length,
			activeEstimatedTokens: this.activeTokens,
			queuedEstimatedTokens: this.queue.reduce((sum, w) => sum + w.tokens, 0),
			tokenBudget: this.tokenBudget,
			currentLimit: this.currentLimit,
			maxLimit: this.limit,
			adaptive: this.adaptive,
		}
	}
}
