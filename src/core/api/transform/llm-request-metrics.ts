import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"
import { performance } from "node:perf_hooks"
import { Logger } from "@/shared/services/Logger"
import type { StreamObservation } from "./stream-observation"

type Outcome = "completed" | "error" | "interrupted"
type Bucket = { http: number; finished: number; usage: number; input: number; output: number; anomalies: number; interrupted: number; protocolSamples: number; malformed: number }
const empty = (): Bucket => ({ http: 0, finished: 0, usage: 0, input: 0, output: 0, anomalies: 0, interrupted: 0, protocolSamples: 0, malformed: 0 })

/** Process-local rolling counters. Tokens are provider-reported usage attributed at completion,
 * not server quota counters. Missing usage is counted separately, never replaced with zero.
 */
export class LlmRateWindow {
	private readonly buckets = new Map<number, Bucket>()
	constructor(private readonly now: () => number = Date.now) {}
	private current(): Bucket {
		const second = Math.floor(this.now() / 1000)
		for (const key of this.buckets.keys()) if (key <= second - 60 || key > second) this.buckets.delete(key)
		let bucket = this.buckets.get(second)
		if (!bucket) { bucket = empty(); this.buckets.set(second, bucket) }
		return bucket
	}
	http(): void { this.current().http++ }
	finish(outcome: Outcome, anomaly: boolean, input?: number, output?: number): void {
		const b = this.current()
		if (outcome === "interrupted") b.interrupted++
		else { b.finished++; if (anomaly) b.anomalies++ }
		if (input !== undefined && output !== undefined) {
			b.usage++; b.input += input; b.output += output
		}
	}
	protocol(malformed: boolean): void { const b = this.current(); b.protocolSamples++; if (malformed) b.malformed++ }
	snapshot() {
		this.current()
		const total = empty()
		for (const b of this.buckets.values()) for (const key of Object.keys(total) as (keyof Bucket)[]) total[key] += b[key]
		return { httpRpm60: total.http, inputTpm60: total.input, outputTpm60: total.output, usageSamples60: total.usage,
			finished60: total.finished, interrupted60: total.interrupted, anomalies60: total.anomalies,
			anomalyPct60: total.finished ? Math.round(1000 * total.anomalies / total.finished) / 10 : null,
			protocolSamples60: total.protocolSamples, malformed60: total.malformed,
			malformedPct60: total.protocolSamples ? Math.round(1000 * total.malformed / total.protocolSamples) / 10 : null }
	}
}

const rates = new LlmRateWindow()
const scope = new AsyncLocalStorage<LlmRequestMetrics>()
let active = 0
const log = (event: string, data: object) => Logger.log("[LLM_METRICS] " + JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, event, ...data }))
const elapsed = (start: number) => Math.round(performance.now() - start)
const safeModel = (model: string) => /^[a-zA-Z0-9_.:/-]{1,160}$/.test(model) ? model : "unknown"

/** One provider stream attempt, including SDK HTTP retries and sampling fallback.
 * Times are client-observed; streaming consumer work can contribute to duration.
 * No request bodies, endpoints, headers, error messages or generated text are logged.
 */
export class LlmRequestMetrics {
	readonly id = randomUUID()
	private readonly start = performance.now()
	private first?: number
	private last?: number
	private firstHttp?: number
	private attempts = 0
	private ended = false
	private readonly model: string

	constructor(model: string) {
		this.model = safeModel(model)
		active++
		log("start", { id: this.id, model: this.model, active, ...rates.snapshot() })
	}
	run<T>(fn: () => T): T { return scope.run(this, fn) }
	httpStart(): number {
		this.firstHttp ??= performance.now()
		const attempt = ++this.attempts
		rates.http()
		log("http_start", { id: this.id, attempt, ...rates.snapshot() })
		return attempt
	}
	httpEnd(attempt: number, start: number, status: number | null): void {
		log("http_end", { id: this.id, attempt, status, headersMs: elapsed(start) })
	}
	content(): void {
		const now = performance.now()
		this.first ??= now
		this.last = now
	}
	finish(outcome: Outcome, obs: StreamObservation): void {
		if (this.ended) return
		this.ended = true
		active--
		const input = obs.context?.promptTokens
		const output = obs.context?.completionTokens
		const anomaly = outcome === "error" || (outcome === "completed" &&
			(obs.finish === "missing" || obs.finish === "length" || obs.finish === "content_filter" || obs.finish === "other" ||
				(obs.text === 0 && obs.toolDeltas === 0)))
		rates.finish(outcome, anomaly, input, output)
		const span = this.first !== undefined && this.last !== undefined ? this.last - this.first : 0
		log("end", { id: this.id, model: this.model, outcome, anomaly, active, httpAttempts: this.attempts,
			durationMs: elapsed(this.start), ttftMs: this.first === undefined ? null : Math.round(this.first - (this.firstHttp ?? this.start)),
			generationSpanMs: span > 0 ? Math.round(span) : null,
			outputTpsApprox: output !== undefined && span >= 100 ? Math.round(output * 10000 / span) / 10 : null,
			finishReason: obs.finish, promptTokens: input ?? null, completionTokens: output ?? null,
			cacheHitTokens: obs.context?.cacheHitTokens ?? null, cacheMissTokens: obs.context?.cacheMissTokens ?? null,
			rawTextChars: obs.rawText, rawReasoningChars: obs.rawReasoning, rawToolDeltas: obs.rawToolDeltas,
			textChars: obs.text, toolDeltas: obs.toolDeltas, ...rates.snapshot() })
	}
}

/** Wrap only the configured OpenAI client's fetch; includes SDK-internal retries.
 * Preserves the original fetch arguments, response and thrown error.
 */
export function observeLlmFetch(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
	return async (input, init) => {
		const metrics = scope.getStore()
		if (!metrics) return fetch(input, init)
		const attempt = metrics.httpStart()
		const start = performance.now()
		try {
			const response = await fetch(input, init)
			metrics.httpEnd(attempt, start, response.status)
			return response
		} catch (error) {
			metrics.httpEnd(attempt, start, null)
			throw error
		}
	}
}

/** Classify only completed streams actually inspected by the task parser. */
export function recordLlmProtocolResult(id: string, request: number, truncatedXml: boolean, invalidNative: boolean): void {
	if (!/^[a-f0-9-]{36}$/.test(id)) return
	rates.protocol(truncatedXml || invalidNative)
	log("protocol", { id, request, truncatedXml, invalidNative, ...rates.snapshot() })
}
