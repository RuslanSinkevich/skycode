import { createContext, type FC, type ReactNode, useCallback, useContext, useMemo, useState } from "react"
import { updateSetting } from "@/components/settings/utils/settingsHandlers"
import en from "./locales/en.json"
import ru from "./locales/ru.json"
import engine from "./locales/engine.json"
import type { Locale, TranslationDictionary } from "./types"

const STORAGE_KEY = "skycode.interfaceLanguage"
const DEFAULT_LOCALE: Locale = "ru"

// Maps interface locale to preferredLanguage display value (used in system prompt)
// allow-any-unicode-next-line
const LOCALE_TO_PREFERRED_LANGUAGE: Record<Locale, string> = {
	// allow-any-unicode-next-line
	ru: "Russian - Русский",
	en: "English",
}

const dictionaries: Record<Locale, TranslationDictionary> = {
	ru: {
		...ru,
		...engine.ru,
		// allow-any-unicode-next-line
		"historyDrawer.deleteAll": "Удалить историю чатов",
		// allow-any-unicode-next-line
		"historyDrawer.deleteAllBusy": "Сначала завершите активные задачи",
		// allow-any-unicode-next-line
		"chat.pendingEditConflict": "Файл содержит неподтверждённые изменения другой задачи. Сначала примите или отклоните их.",
		// allow-any-unicode-next-line
		"features.showContextTrim": "Показывать операции оптимизации контекста",
		// allow-any-unicode-next-line
		"features.showContextTrimDescription": "Показывать освобождённые блоки и кнопку восстановления в чате. Не влияет на оптимизацию.",
		// allow-any-unicode-next-line
		"features.contextTrimDescription": "Устаревшие чтения файлов и выводы команд заменяются заглушками. Агент может освобождать блоки с заметками о важных находках. История сохраняется; показ операций настраивается отдельно.",
	},
	en: {
		...en,
		...engine.en,
		"historyDrawer.deleteAll": "Delete chat history",
		"historyDrawer.deleteAllBusy": "Finish active tasks first",
		"chat.pendingEditConflict": "This file has pending changes from another task. Accept or reject them first.",
		"features.showContextTrim": "Show context optimization operations",
		"features.showContextTrimDescription": "Show released blocks and Restore actions in chat. Does not affect optimization.",
		"features.contextTrimDescription": "Old file reads and command output are replaced with stubs. The agent can release blocks with notes about important findings. History is retained; operation visibility is configured separately.",
	},
}

interface I18nContextValue {
	locale: Locale
	setLocale: (locale: Locale) => void
	t: (key: string, params?: Record<string, string | number>) => string
}

const I18nContext = createContext<I18nContextValue | undefined>(undefined)

function resolveInitialLocale(): Locale {
	const stored = localStorage.getItem(STORAGE_KEY)
	if (stored === "ru" || stored === "en") {
		return stored
	}
	return DEFAULT_LOCALE
}

function interpolate(value: string, params?: Record<string, string | number>): string {
	if (!params) {
		return value
	}
	let result = value
	for (const [key, paramValue] of Object.entries(params)) {
		result = result.replace(new RegExp(`\\{\\{${key}\\}\\}`, "g"), String(paramValue))
	}
	return result
}

export const I18nProvider: FC<{ children: ReactNode }> = ({ children }) => {
	const [locale, setLocaleState] = useState<Locale>(() => resolveInitialLocale())

	const setLocale = useCallback((next: Locale) => {
		setLocaleState(next)
		localStorage.setItem(STORAGE_KEY, next)
		// Sync model language: use same language for AI communication and thinking
		updateSetting("preferredLanguage", LOCALE_TO_PREFERRED_LANGUAGE[next])
		updateSetting("alwaysThinkInPreferredLanguage", true)
	}, [])

	const t = useCallback(
		(key: string, params?: Record<string, string | number>) => {
			const current = dictionaries[locale]?.[key]
			const fallback = dictionaries[DEFAULT_LOCALE]?.[key]
			return interpolate(current ?? fallback ?? key, params)
		},
		[locale],
	)

	const value = useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t])
	return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n() {
	const context = useContext(I18nContext)
	if (!context) {
		throw new Error("useI18n must be used within I18nProvider")
	}
	return context
}

export const AVAILABLE_LOCALES: Array<{ value: Locale; labelKey: string }> = [
	{ value: "ru", labelKey: "language.russian" },
	{ value: "en", labelKey: "language.english" },
]

export type { Locale }
