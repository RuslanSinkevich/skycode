import { Logger } from "@/shared/services/Logger"

interface RetryOptions {
	maxRetries?: number
	baseDelay?: number
	maxDelay?: number
	// [SKYCODE] Потолок для задержки, которую назначил сервер (Retry-After / reset-заголовки).
	// Отдельен от maxDelay, который ограничивает рост собственного backoff'а.
	maxServerDelay?: number
	retryAllErrors?: boolean
}

const DEFAULT_OPTIONS: Required<RetryOptions> = {
	maxRetries: 3,
	baseDelay: 1_000,
	maxDelay: 10_000,
	maxServerDelay: 60_000,
	retryAllErrors: false,
}

export class RetriableError extends Error {
	status: number = 429
	retryAfter?: number

	constructor(message: string, retryAfter?: number, options?: ErrorOptions) {
		super(message, options)
		this.name = "RetriableError"

		this.retryAfter = retryAfter
	}
}

// [SKYCODE] Транспортные сбои, которые имеет смысл повторять: обрыв соединения, таймаут,
// DNS, 5xx на стороне шлюза. Раньше ретраился только 429, поэтому каждый «Connection error»
// на самостоятельно поднятом OpenAI-совместимом эндпоинте прилетал пользователю как отказ.
const TRANSIENT_ERROR_CODES = new Set([
	"ECONNABORTED",
	"ECONNREFUSED",
	"ECONNRESET",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"ENOTFOUND",
	"EAI_AGAIN",
	"EPIPE",
	"ETIMEDOUT",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_SOCKET",
])

const TRANSIENT_MESSAGE_RE = /connection error|request timed out|socket hang up|network error|fetch failed|terminated/i

function isAbortError(error: any): boolean {
	const name = error?.name
	return name === "AbortError" || name === "APIUserAbortError" || /request was aborted/i.test(error?.message ?? "")
}

function isTransientError(error: any): boolean {
	if (typeof error?.status === "number" && error.status >= 500) {
		return true
	}
	for (const code of [error?.code, error?.errno, error?.cause?.code, error?.cause?.errno]) {
		if (typeof code === "string" && TRANSIENT_ERROR_CODES.has(code)) {
			return true
		}
	}
	return TRANSIENT_MESSAGE_RE.test(error?.message ?? "")
}

// [SKYCODE] Node ограничивает задержку таймера значением 2^31-1 мс: при большем выходит
// TimeoutOverflowWarning, и таймер срабатывает немедленно — ретрай улетает без паузы.
const MAX_TIMER_MS = 2_147_483_647
// Legacy providers may send Unix timestamps in Retry-After; do not mistake ordinary long delays for timestamps.
const LEGACY_EPOCH_SECONDS_MIN = 1_000_000_000
// Порядок величины, после которого метка от эпохи задана в миллисекундах, а не в секундах.
const EPOCH_MS_THRESHOLD = 1e11
// «Wed, 21 Oct 2015 07:28:00 GMT»: HTTP-date по RFC 9110 начинается с дня недели.
const HTTP_DATE_RE = /^[a-z]{3},?\s/i

type ParsedDelay = { kind: "delay"; ms: number } | { kind: "too-long"; ms: number } | { kind: "stale" }

function clampTimerMs(ms: number): number {
	if (!Number.isFinite(ms)) {
		return 0
	}
	return Math.min(Math.max(0, Math.ceil(ms)), MAX_TIMER_MS)
}

function epochToMs(value: number): number {
	return value >= EPOCH_MS_THRESHOLD ? value : value * 1000
}

function fromAbsoluteMs(targetMs: number, maxServerDelay: number): ParsedDelay {
	const delta = targetMs - Date.now()
	// Метка в прошлом (сервер отстал, часы разъехались): ждать нечего, но и указаний нет —
	// значение считаем негодным и уходим на экспоненциальный backoff.
	if (!Number.isFinite(delta) || delta <= 0) {
		return { kind: "stale" }
	}
	return delta > maxServerDelay ? { kind: "too-long", ms: delta } : { kind: "delay", ms: delta }
}

function fromDeltaSeconds(seconds: number, maxServerDelay: number): ParsedDelay {
	const ms = seconds * 1000
	if (!Number.isFinite(ms)) {
		return { kind: "stale" }
	}
	return ms > maxServerDelay ? { kind: "too-long", ms } : { kind: "delay", ms }
}

/** Значение заголовка может прийти строкой, числом или через fetch-`Headers`. */
function readHeaderValue(headers: any, name: string): string | undefined {
	if (!headers) {
		return undefined
	}
	if (typeof headers.get === "function") {
		const value = headers.get(name)
		if (typeof value === "string") {
			return value
		}
	}
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() !== name) {
			continue
		}
		const value = headers[key]
		if (typeof value === "string" || typeof value === "number") {
			return String(value)
		}
	}
	return undefined
}

/**
 * Разбирает значение заголовка задержки.
 *
 * `absolute: false` — Retry-After: дробные секунды («0.5»), целые секунды, HTTP-date либо метка
 * от эпохи (что именно — решаем по порядку величины). `absolute: true` — reset-заголовки
 * OpenAI-совместимых шлюзов, они всегда метка от эпохи.
 */
function parseRetryDelayValue(raw: string, absolute: boolean, maxServerDelay: number): ParsedDelay {
	const value = raw.trim()
	if (value === "") {
		return { kind: "stale" }
	}

	if (!absolute && HTTP_DATE_RE.test(value)) {
		const httpDate = Date.parse(value)
		return Number.isNaN(httpDate) ? { kind: "stale" } : fromAbsoluteMs(httpDate, maxServerDelay)
	}

	if (!/^\d+(?:\.\d+)?$/.test(value)) return { kind: "stale" }
	const numeric = Number(value)
	if (!Number.isFinite(numeric) || numeric < 0) {
		return { kind: "stale" }
	}
	if (absolute || numeric >= LEGACY_EPOCH_SECONDS_MIN) {
		return fromAbsoluteMs(epochToMs(numeric), maxServerDelay)
	}
	return fromDeltaSeconds(numeric, maxServerDelay)
}

/**
 * Сколько ждать до повтора. `propagate: true` — сервер просит паузу больше разумного лимита:
 * ретрай раньше времени нарушил бы его указание, поэтому исходную ошибку отдаём наружу.
 */
function resolveRetryDelayMs(
	error: any,
	attempt: number,
	limits: { baseDelay: number; maxDelay: number; maxServerDelay: number },
): { ms: number } | { propagate: true } {
	const { baseDelay, maxDelay, maxServerDelay } = limits
	const headers = error?.headers
	const ownRetryAfter = error?.retryAfter
	const candidates: Array<{ raw: string | undefined; absolute: boolean }> = [
		{ raw: readHeaderValue(headers, "retry-after"), absolute: false },
		{ raw: readHeaderValue(headers, "x-ratelimit-reset"), absolute: true },
		{ raw: readHeaderValue(headers, "ratelimit-reset"), absolute: true },
		// Провайдер (gemini) уже привёл задержку к секундам — это дельта.
		{
			raw: ownRetryAfter === undefined || ownRetryAfter === null ? undefined : String(ownRetryAfter),
			absolute: false,
		},
	]

	for (const candidate of candidates) {
		if (candidate.raw === undefined) {
			continue
		}
		const parsed = parseRetryDelayValue(candidate.raw, candidate.absolute, maxServerDelay)
		if (parsed.kind === "too-long") {
			return { propagate: true }
		}
		if (parsed.kind === "delay") {
			return { ms: clampTimerMs(parsed.ms) }
		}
	}

	// Ни один заголовок не разобрался или все устарели — предсказуемый экспоненциальный backoff.
	return { ms: clampTimerMs(Math.min(maxDelay, baseDelay * 2 ** attempt)) }
}

export function withRetry(options: RetryOptions = {}) {
	const { maxRetries, baseDelay, maxDelay, maxServerDelay, retryAllErrors } = { ...DEFAULT_OPTIONS, ...options }

	return (_target: any, _propertyKey: string, descriptor: PropertyDescriptor) => {
		const originalMethod = descriptor.value

		descriptor.value = async function* (...args: any[]) {
			for (let attempt = 0; attempt < maxRetries; attempt++) {
				// [SKYCODE] Ретрай перезапускает генератор с нуля, а чанки, которые потребитель уже
				// получил, никуда не денутся — повтор склеил бы ответ сам с собой. Поэтому повторяем
				// только сбой, случившийся до первого чанка.
				let yieldedChunk = false
				try {
					for await (const chunk of originalMethod.apply(this, args)) {
						yieldedChunk = true
						yield chunk
					}
					return
				} catch (error: any) {
					const isRateLimit = error?.status === 429 || error instanceof RetriableError
					const isLastAttempt = attempt === maxRetries - 1
					const isRetriable = isRateLimit || isTransientError(error) || retryAllErrors

					if (!isRetriable || isLastAttempt || isAbortError(error) || yieldedChunk) {
						throw error
					}

					// Задержка из заголовков провайдера. Если сервер просит паузу дольше разумного
					// лимита — не обманываем его ранним ретраем, отдаём исходную ошибку.
					const resolved = resolveRetryDelayMs(error, attempt, { baseDelay, maxDelay, maxServerDelay })
					if ("propagate" in resolved) {
						Logger.warn(`[retry] Сервер запросил паузу дольше ${maxServerDelay} мс — пробрасываю ошибку без повтора`)
						throw error
					}
					const delay = resolved.ms

					const handlerInstance = this as any
					if (handlerInstance.options?.onRetryAttempt) {
						try {
							await handlerInstance.options.onRetryAttempt(attempt + 1, maxRetries, delay, error)
						} catch (e) {
							Logger.error("Error in onRetryAttempt callback:", e)
						}
					}

					await new Promise((resolve) => setTimeout(resolve, delay))
				}
			}
		}

		return descriptor
	}
}
