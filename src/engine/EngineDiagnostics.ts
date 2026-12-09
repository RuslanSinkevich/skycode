import { Logger } from "@/shared/services/Logger"
import type { AgentContextUsage, AgentDiagnosticMessage } from "@/services/external-access/ExternalAgentTasks"

const MAX_MESSAGES = 32
const MAX_LOGS = 128

function mentionsRipgrep(text: string): boolean {
	return /\bripgrep\b|rg\.exe|binary rg|'rg'|\brg\b/i.test(text)
}

/**
 * [SKYCODE] Упоминание rg ≠ отсутствие бинарника. Раньше любое сообщение с
 * "ripgrep"/"'rg'" классифицировалось как unavailable, и таймауты, частичные
 * результаты и nonzero exit вводили в заблуждение. Здесь только настоящие
 * признаки «бинарник не найден / не запустился»; остальное — отдельные
 * фиксированные метки. Сырые логи наружу не отдаём.
 */
function classifyRipgrepFailure(text: string): string | undefined {
	if (!mentionsRipgrep(text)) { return undefined }
	// Настоящее отсутствие или невозможность запуска: ENOENT/ENOEXEC при spawn, путь не найден.
	if (/could not find binary|binary (?:rg|ripgrep).*unavailable|(?:spawn|failed to start|process error).*\b(?:ENOENT|ENOEXEC)\b/i.test(text)) return "Ripgrep binary unavailable"
	if (/timed out|\btimeout\b|ETIMEDOUT|stopped after \d+\s*s\b/i.test(text)) return "Operation timed out"
	// Процесс отработал частично: nonzero exit, сигнал, явная отметка о неполноте.
	if (/incomplete|partial|stopped early|exited with code|killed by|terminated by signal|exit code/i.test(text)) return "Search results incomplete (ripgrep stopped early)"
	return "Search failed (ripgrep error)"
}

export const BROWSER_TRANSPORT_DIAGNOSTICS = [
	"Browser WebSocket: server rejected slow client",
	"Browser WebSocket: server rejected binary frame",
	"Browser WebSocket: server rejected invalid JSON",
	"Browser WebSocket: server RPC failed",
	"Browser WebSocket: server shutting down",
	"Browser WebSocket: inbound payload too large",
	"Browser WebSocket: socket error",
	"Browser WebSocket: abnormal closure",
	"Browser WebSocket: peer protocol closure",
	"Browser WebSocket: other closure",
] as const
const browserTransportDiagnostics = new Set<string>(BROWSER_TRANSPORT_DIAGNOSTICS)

/** Never export raw provider errors, tool payloads, file contents or request bodies. */
export function classifyDiagnostic(text: string): string {
	if (browserTransportDiagnostics.has(text)) return text
	// A stream may end normally yet contain no usable assistant output. This is an observation,
	// not proof that the model rather than the provider adapter caused it.
	if (text.startsWith("No usable assistant response") ||
		text.startsWith("Invalid API Response: The provider returned an empty or unparsable response.") ||
		text === "No assistant message was received. Would you like to retry the request?") {
		return "Response ended without usable assistant output"
	}
	if (/EPERM|EBUSY|EACCES/.test(text) && /rename/i.test(text)) return "Filesystem rename denied or busy (atomic write)"
	if (/reading ['"]ts['"]/.test(text)) return "TypeError: cannot read timestamp of undefined message"
	const ripgrep = classifyRipgrepFailure(text)
	if (ripgrep) return ripgrep
	if (/API key|authentication|unauthorized|\b401\b/i.test(text)) return "Provider authentication failed or missing credentials"
	if (/\b429\b|rate.limit/i.test(text)) return "Provider rate limit"
	if (/\b403\b|forbidden/i.test(text)) return "Provider or resource access denied"
	if (/timeout|timed out|ETIMEDOUT|stopped after \d+\s*s\b/i.test(text)) return "Operation timed out"
	if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|network/i.test(text)) return "Network connection failed"
	if (/\b50[0234]\b/.test(text)) return "Provider or upstream server error"
	if (/persist|write task history/i.test(text)) return "State persistence failed"
	return "Other error (raw details withheld)"
}

/** Best-effort filtering of assistant-visible prose, not a guarantee against arbitrary secrets. */
export function sanitizeDiagnosticText(text: string): string {
	return text
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
		.replace(/-----BEGIN[\s\S]*?(?:-----END[^\n]*-----|$)/g, "[REDACTED]")
		.split("\n")
		.map(line => /api[ _-]?key|access[ _-]?token|refresh[ _-]?token|authorization|bearer|password|secret|cookie|credential|парол|токен|ключ доступа/i.test(line) ? "[REDACTED SENSITIVE LINE]" : line
			.replace(/https?:\/\/[^\s<>"']+/g, "[URL]")
			.replace(/[A-Za-z0-9_+/=-]{32,}/g, "[REDACTED]"))
		.join("\n").slice(0, 1500)
}

export function diagnosticMessages(messages: readonly { ts: number; type: string; say?: string; ask?: string; text?: string; partial?: boolean }[]): AgentDiagnosticMessage[] {
	const result: AgentDiagnosticMessage[] = []
	for (const message of messages.slice(-100)) {
		if (!message.text || message.partial) continue
		const kind = message.type === "say" ? message.say : message.ask
		if (kind === "error" || kind === "error_retry" || kind === "api_req_failed") {
			let detail = message.text
			if (kind === "error_retry") {
				try {
					const retry: unknown = JSON.parse(detail)
					if (retry && typeof retry === "object" && "errorMessage" in retry && typeof retry.errorMessage === "string") {
						detail = retry.errorMessage
					}
				} catch { /* Old messages may contain plain text. */ }
			}
			result.push({ ts: message.ts, kind, text: classifyDiagnostic(detail) })
		} else if (message.type === "say" && kind === "text") {
			result.push({ ts: message.ts, kind, text: sanitizeDiagnosticText(message.text.replaceAll("[TOOL_DIAGNOSTIC]", "[assistant diagnostic claim]")) })
		}
	}
	return result.slice(-MAX_MESSAGES)
}

/** Last reported request usage, not a live token estimate for the next prompt. */
export function lastReportedContextUsage(
	messages: readonly { ts: number; type: string; say?: string; text?: string; partial?: boolean }[],
	limits: { contextWindow: number; autoCompactThresholdTokens: number },
): AgentContextUsage | undefined {
	const { contextWindow, autoCompactThresholdTokens } = limits
	if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0 ||
		!Number.isSafeInteger(autoCompactThresholdTokens) || autoCompactThresholdTokens <= 0 ||
		autoCompactThresholdTokens > contextWindow) return undefined
	for (let i = messages.length - 1; i >= Math.max(0, messages.length - 256); i--) {
		const m = messages[i]
		if (m.type !== "say" || m.say !== "api_req_started" || m.partial || !m.text ||
			!Number.isSafeInteger(m.ts) || m.ts < 0) continue
		try {
			const info = JSON.parse(m.text)
			if (!info || info.cancelReason !== undefined || info.streamingFailedMessage !== undefined) continue
			const counts = [info.tokensIn, info.tokensOut, info.cacheWrites, info.cacheReads]
			if (counts.some(n => !Number.isSafeInteger(n) || n < 0)) continue
			const tokensUsed = counts.reduce((sum, n) => sum + n, 0)
			if (!Number.isSafeInteger(tokensUsed) || tokensUsed <= 0) continue
			return { source: "last-reported-request", requestTimestamp: m.ts, tokensUsed, contextWindow, autoCompactThresholdTokens }
		} catch { /* Missing or malformed usage is not zero usage. */ }
	}
	return undefined
}

export function captureEngineDiagnostics() {
	const entries: { at: number; level: string; text: string }[] = []
	const close = Logger.observe((level, message) => {
		if (level !== "ERROR" && level !== "WARN") return
		entries.push({ at: Date.now(), level, text: classifyDiagnostic(message) })
		if (entries.length > MAX_LOGS) entries.shift()
	})
	return {
		get: (since: number, until: number) => entries.filter(entry => entry.at >= since && entry.at <= until).slice(-64),
		close,
	}
}
