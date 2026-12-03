// [SKYCODE] Подрезка контекста по частям: общие типы для расширения и webview.

export type TrimRule = "stale-read" | "edited-read" | "old-output" | "old-search" | "done-step" | "released"

/** Нагрузка say("context_trim") — служебная строка в чате. */
export interface ContextTrimSayPayload {
	/** Метка времени пачки в contextHistoryUpdates — по ней «Вернуть» снимает подрезку */
	batch: number
	savedTokens: number
	items: { rule: TrimRule; tool: string; target: string; tokens: number; note?: string }[]
	undone?: boolean
}

export function parseContextTrimSayPayload(text: string | undefined): ContextTrimSayPayload | null {
	if (!text) {
		return null
	}
	try {
		const data = JSON.parse(text) as ContextTrimSayPayload
		if (typeof data?.batch !== "number" || !Array.isArray(data.items)) {
			return null
		}
		return data
	} catch {
		return null
	}
}
