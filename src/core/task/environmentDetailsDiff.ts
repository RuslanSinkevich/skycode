// [SKYCODE] Чистые помощники для environment_details: не слать неизменившиеся секции
// и ограничивать вывод терминала. Без зависимостей от vscode — легко тестировать.

export interface EnvSectionInput {
	key: string
	/** Готовый текст секции (с заголовком). Пустая строка — секции нет. */
	body: string
	/** Секция уходит каждый раз (режим, использование контекста). */
	always?: boolean
	/** Секция уходит не чаще чем раз в N мс (время); содержимое не сравнивается. */
	minIntervalMs?: number
	/** Explicit replacement if a previously present state disappears. */
	clearBody?: string
}

export interface EnvSectionCache {
	/** Значение conversationHistoryDeletedRange, с которым собран кэш: сменилось — контекст урезан, шлём всё заново. */
	deletedRangeKey: string
	sections: Record<string, { body: string; sentAt: number }>
}

export const ENV_TIME_INTERVAL_MS = 10 * 60 * 1000

export function deletedRangeToKey(range: [number, number] | undefined): string {
	return range ? `${range[0]}-${range[1]}` : ""
}

/**
 * Решает, какие секции отправить в этот раз. Возвращает тексты (в исходном порядке) и новый кэш.
 * Первый вызов (кэша нет) или смена deletedRange — всё целиком.
 */
export function selectEnvSections(
	sections: EnvSectionInput[],
	prev: EnvSectionCache | undefined,
	deletedRangeKey: string,
	now: number,
	forceAll = false,
): { texts: Map<string, string>; cache: EnvSectionCache } {
	const resend = forceAll || !prev || prev.deletedRangeKey !== deletedRangeKey
	const next: EnvSectionCache = {
		deletedRangeKey,
		sections: resend ? {} : { ...prev!.sections },
	}
	const texts = new Map<string, string>()

	for (const s of sections) {
		if (!s.body) {
			// A disappearance supersedes the last state, including after truncation.
			if (s.clearBody && (next.sections[s.key] || prev?.sections[s.key])) texts.set(s.key, s.clearBody)
			delete next.sections[s.key]
			continue
		}
		const old = next.sections[s.key]
		let send: boolean
		if (resend || !old || s.always) {
			send = true
		} else if (s.minIntervalMs !== undefined) {
			send = now - old.sentAt >= s.minIntervalMs
		} else {
			send = old.body !== s.body
		}
		if (send) {
			texts.set(s.key, s.body)
			// У always-секций тело не храним: сравнивать их не нужно
			next.sections[s.key] = { body: s.always ? "" : s.body, sentAt: now }
		}
	}
	return { texts, cache: next }
}

export const TERMINAL_OUTPUT_MAX_LINES = 40
export const TERMINAL_OUTPUT_MAX_CHARS = 4000

/** Оставляет последние строки вывода терминала в пределах лимитов, сверху пишет сколько строк опущено. */
export function capTerminalOutput(
	output: string,
	maxLines = TERMINAL_OUTPUT_MAX_LINES,
	maxChars = TERMINAL_OUTPUT_MAX_CHARS,
): string {
	const lines = output.split("\n")
	let kept = lines.length > maxLines ? lines.slice(-maxLines) : lines
	let size = kept.reduce((n, l) => n + l.length + 1, 0)
	while (kept.length > 1 && size > maxChars) {
		size -= kept[0].length + 1
		kept = kept.slice(1)
	}
	if (kept.length === 1 && kept[0].length > maxChars) {
		kept = [kept[0].slice(-maxChars)]
	}
	const omitted = lines.length - kept.length
	const truncatedSingle = kept.length === 1 && kept[0] !== lines[lines.length - 1]
	if (omitted <= 0 && !truncatedSingle) {
		return output
	}
	return `(… ${omitted} earlier lines omitted)\n${kept.join("\n")}`
}


// State snapshots are replaceable; event output and user/tool messages are not.
const STATE_KEYS = new Set(["roots", "visible", "tabs", "userTerminals", "time", "contextLedger", "contextUsage", "mode", "criticalRules"])
export const ENV_COMPACTION_BATCH_MESSAGES = 12

export function formatEnvState(key: string, body: string): string {
	if (!STATE_KEYS.has(key) || /<\/?env_state\b/i.test(body)) return body
	return '\n\n<env_state key="' + key + '">\n' + body.trim() + '\n</env_state>\n'
}

/**
 * Compact the API projection only, retaining each key's latest snapshot in a stable
 * historical prefix. Preserve the recent tail, terminal output, file-change events,
 * tool results and all original persisted messages. Batch boundaries avoid changing
 * a cached prefix after every individual request.
 */
export function compactEnvironmentHistory<T extends import("@anthropic-ai/sdk").Anthropic.Messages.MessageParam>(messages: T[]): T[] {
	const prefixEnd = Math.floor(Math.max(0, messages.length - 1) / ENV_COMPACTION_BATCH_MESSAGES) * ENV_COMPACTION_BATCH_MESSAGES
	if (prefixEnd === 0) return messages
	const seen = new Set<string>()
	const result = messages.slice()
	for (let i = prefixEnd - 1; i >= 0; i--) {
		const message = messages[i]
		if (message.role !== "user" || !Array.isArray(message.content)) continue
		let changed = false
		const content = message.content.map(block => {
			if (block.type !== "text" || !/^<environment_details>\r?\n[\s\S]*\r?\n<\/environment_details>$/.test(block.text)) return block
			// Keep the most recent occurrence of each state key in the historical prefix.
			// Reverse traversal of sections also handles repeated keys within one block.
			const matches = [...block.text.matchAll(/^<env_state key="([A-Za-z]+)">\r?\n[\s\S]*?^<\/env_state>[ \t]*(?:\r?\n|$)/gm)]
			let updated = block.text
			for (let j = matches.length - 1; j >= 0; j--) {
				const match = matches[j]
				if (!STATE_KEYS.has(match[1])) continue
				if (seen.has(match[1])) {
					updated = updated.slice(0, match.index!) + updated.slice(match.index! + match[0].length)
				} else seen.add(match[1])
			}
			if (updated === block.text) return block
			changed = true
			return { ...block, text: updated }
		})
		if (changed) result[i] = { ...message, content } as T
	}
	return result
}
