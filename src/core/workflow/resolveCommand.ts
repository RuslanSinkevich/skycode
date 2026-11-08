import type { SkycodeRulesToggles } from "@shared/skycode-rules"
import type { WorkflowDefinition } from "./types"

// [SKYCODE] Один поиск сценария по команде «/имя» для чата и для запуска пошагового сценария.
// Сценарий — файл из папки Workflows: .md/.txt — текстовая инструкция, .yaml/.yml — пошаговый.

/** Команда в тексте: в начале или после пробела, буквы любого алфавита, цифры, «_», «.», «-». */
export const SLASH_COMMAND_IN_TEXT = /(^|\s)\/([\p{L}\p{N}_.-]+)(?=\s|$)/u

const SCENARIO_EXT = /\.(md|txt|yaml|yml)$/i

export function isMultiStepPath(filePath: string): boolean {
	return /\.(yaml|yml)$/i.test(filePath)
}

export function fileNameOf(filePath: string): string {
	return filePath.replace(/^.*[/\\]/, "")
}

/** Имя команды для файла: без расширения («review.yaml» → «review»). */
export function commandNameOf(filePath: string): string {
	return fileNameOf(filePath).replace(SCENARIO_EXT, "")
}

export interface ResolvedScenario {
	fullPath: string
	fileName: string
	multiStep: boolean
}

/**
 * Находит включённый сценарий по имени команды. Подходит и полное имя файла («/review.yaml»),
 * и имя без расширения («/review»). Сценарии проекта важнее глобальных; точное имя файла важнее имени без расширения.
 */
export function resolveScenario(
	commandName: string,
	localToggles: SkycodeRulesToggles = {},
	globalToggles: SkycodeRulesToggles = {},
): ResolvedScenario | undefined {
	const enabled = [...Object.entries(localToggles), ...Object.entries(globalToggles)]
		.filter(([, on]) => on)
		.map(([fullPath]) => fullPath)

	const found = enabled.find((p) => fileNameOf(p) === commandName) ?? enabled.find((p) => commandNameOf(p) === commandName)
	if (!found) {
		return undefined
	}
	return { fullPath: found, fileName: fileNameOf(found), multiStep: isMultiStepPath(found) }
}

/**
 * Пошаговый сценарий, вызванный посреди задачи: оркестратор там не запустить, поэтому шаги идут одним
 * сообщением с требованием выполнять их по очереди.
 */
export function renderStepsAsInstructions(definition: WorkflowDefinition): string {
	const steps = definition.steps.filter((s) => s.enabled)
	const lines = [
		`Step-by-step scenario "${definition.name}". Do the steps strictly in order, one at a time: finish a step before starting the next one, and briefly say which step you are on.`,
		"",
	]
	steps.forEach((step, i) => {
		lines.push(`Step ${i + 1} of ${steps.length}: ${step.name}`, step.prompt, "")
	})
	return lines.join("\n").trim()
}
