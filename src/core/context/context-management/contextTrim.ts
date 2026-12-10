import { Anthropic } from "@anthropic-ai/sdk"
import type { TrimRule } from "@shared/contextTrim"
import { estimateTokens } from "./contextBreakdown"

// [SKYCODE] Подрезка контекста по частям (этап 1 docs/internals/plans/context-trim.md).
// Чистые функции: по истории запросов находят блоки, которые можно заменить заглушкой,
// и строят текст заглушки. Применяет и откатывает подрезки ContextManager.

export type { TrimRule }

/** Уровень заполнения относительно порога автосжатия T. */
export enum TrimLevel {
	/** < 0,6 T — ничего не трогаем, бережём кэш промпта */
	NONE = 0,
	/** ≥ 0,6 T — только перекрытые чтения */
	SOFT = 1,
	/** ≥ 0,85 T — все правила */
	HARD = 2,
	/** ≥ T — все правила, сразу, перед решением о полном сжатии */
	LIMIT = 3,
}

export const TRIM_SOFT_RATIO = 0.6
export const TRIM_HARD_RATIO = 0.85
/** Последние сообщения, которые не трогаем: 3 хода = 6 сообщений */
export const PROTECTED_TAIL_MESSAGES = 6
/** Возраст (в ходах), после которого вывод команд и поиска считается старым */
export const OLD_AFTER_TURNS = 6
/** Не чаще одного применения за столько запросов (кроме пересечения порога вверх) */
export const TRIM_MIN_REQUESTS_BETWEEN = 5
/** Ниже этой суммарной экономии подрезку не применяем: сброс кэша дороже */
export const TRIM_MIN_BATCH_TOKENS = 2000
/** Перечитали в течение стольких сообщений после подрезки (5 ходов) — файл больше не трогаем */
export const REREAD_WINDOW_MESSAGES = 10

const MIN_TOKENS: Record<TrimRule, number> = {
	"stale-read": 200,
	"edited-read": 300,
	"old-output": 1500,
	"old-search": 400,
	"done-step": 500,
	released: 0,
}
const OUTPUT_KEEP_HEAD = 20
const OUTPUT_KEEP_TAIL = 20
const SEARCH_KEEP_LINES = 10

const READ_TOOLS = new Set(["read_file"])
const EDIT_TOOLS = new Set(["write_to_file", "replace_in_file", "replace_text", "delete_block", "delete_file", "edit_notebook"])
const COMMAND_TOOLS = new Set(["execute_command"])
const SEARCH_TOOLS = new Set(["search_files", "list_files", "codebase search", "glob", "list_code_definition_names"])

const PARTIAL_READ_RANGE = /\[File has \d+ lines; showing (\d+)-(\d+)\./
const UNCHANGED_STUB = "[File unchanged since you read it"
const PARTIAL_EDIT_MARKER = "only the changed parts are shown"
const TOOL_ERROR_PREFIX = "The tool execution failed"
/** Метка крупного блока в начале результата инструмента: «[ctx:r12 · 4.2k]» */
const LABEL_LINE = /^\[ctx:(r\d+)(?: · [^\]\n]*)?\]\n/
const LABEL_ANYWHERE = /^\[ctx:r(\d+)(?: · [^\]\n]*)?\]$/gm
/** Для release защищено только последнее сообщение — результат текущего вызова */
const RELEASE_PROTECTED_TAIL_MESSAGES = 1
/** С какого размера результат инструмента получает метку */
export const LABEL_MIN_TOKENS = 1500
/** Не больше стольких id в одном release */
export const MAX_RELEASE_IDS = 10
/** Строк в списке «# Context» */
export const LEDGER_MAX_ENTRIES = 10
/** Метка нашей заглушки: по ней узнаём уже подрезанный блок */
export const TRIM_STUB_PREFIX = "[ctx removed"

export interface TrimCandidate {
	messageIndex: number
	blockIndex: number
	rule: TrimRule
	tool: string
	target: string
	tokensBefore: number
	replacement: string
	tokensAfter: number
	/** released: заметка модели */
	note?: string
}

/** Уже применённая подрезка (из метаданных ContextManager) */
export interface TrimRecord {
	messageIndex: number
	blockIndex: number
	rule: TrimRule
	tool: string
	target: string
	/** Длина истории в момент подрезки */
	historyLength: number
}

interface ToolResultInfo {
	messageIndex: number
	blockIndex: number
	tool: string
	target: string
	/** Нормализованный путь для read/edit */
	path?: string
	header: string
	body: string
	text: string
	failed: boolean
	/** read_file: диапазон частичного чтения, если был */
	range?: string
	/** read_file: заглушка «не изменился» */
	stub: boolean
	/** edit: в результате весь итоговый файл */
	fullEcho: boolean
	/** Метка блока [ctx:rN] (этап 2), если есть */
	label?: string
}

export function getBlockText(block: Anthropic.Messages.ContentBlockParam): string | null {
	if (block.type === "text") {
		return block.text
	}
	if (block.type === "tool_result") {
		if (typeof block.content === "string") {
			return block.content
		}
		if (Array.isArray(block.content) && block.content.length === 1) {
			const inner = block.content[0]
			if (inner && inner.type === "text") {
				return inner.text
			}
		}
	}
	return null
}

/** Путь для сравнения: прямые слэши, без «./», в нижнем регистре */
export function normalizePath(p: string): string {
	return p.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "").toLowerCase()
}

/** Пути совпадают, если равны или один — хвост другого (относительный против абсолютного) */
export function samePath(a: string, b: string): boolean {
	if (a === b) {
		return true
	}
	return a.endsWith(`/${b}`) || b.endsWith(`/${a}`)
}

/** Разбор «[tool for 'target'] Result:\n…». Возвращает null, если блок не результат инструмента */
export function parseToolResult(
	text: string,
): { tool: string; target: string; header: string; body: string; label?: string } | null {
	const end = text.indexOf("] Result:")
	if (!text.startsWith("[") || end < 0 || end > 2000) {
		return null
	}
	const header = text.slice(0, end + "] Result:".length)
	const inner = header.slice(1, end)
	const toolMatch = inner.match(/^([a-z_]+(?: search)?)/)
	if (!toolMatch) {
		return null
	}
	const tool = toolMatch[1]
	const first = inner.indexOf("'")
	const last = inner.lastIndexOf("'")
	let target = first >= 0 && last > first ? inner.slice(first + 1, last) : ""
	// search_files / glob: «'regex' in 'pattern'» — цель — первая часть
	const inSplit = target.indexOf("' in '")
	if (inSplit >= 0) {
		target = target.slice(0, inSplit)
	}
	let body = text.slice(header.length).replace(/^\n/, "")
	const labelMatch = body.match(LABEL_LINE)
	if (labelMatch) {
		body = body.slice(labelMatch[0].length)
	}
	return { tool, target, header, body, label: labelMatch?.[1] }
}

function collectToolResults(
	messages: Anthropic.Messages.MessageParam[],
	startIndex: number,
	isTouched: (messageIndex: number, blockIndex: number) => boolean,
): { all: ToolResultInfo[]; touched: Set<string> } {
	const all: ToolResultInfo[] = []
	const touched = new Set<string>()
	for (let i = Math.max(startIndex, 0); i < messages.length; i++) {
		const message = messages[i]
		if (message.role !== "user" || !Array.isArray(message.content)) {
			continue
		}
		message.content.forEach((block, blockIndex) => {
			const text = getBlockText(block)
			if (!text) {
				return
			}
			const parsed = parseToolResult(text)
			if (!parsed) {
				return
			}
			if (isTouched(i, blockIndex) || text.startsWith(TRIM_STUB_PREFIX)) {
				touched.add(`${i}:${blockIndex}`)
			}
			const isFile = READ_TOOLS.has(parsed.tool) || EDIT_TOOLS.has(parsed.tool)
			const rangeMatch = parsed.body.match(PARTIAL_READ_RANGE)
			all.push({
				messageIndex: i,
				blockIndex,
				tool: parsed.tool,
				target: parsed.target,
				path: isFile && parsed.target ? normalizePath(parsed.target) : undefined,
				header: parsed.header,
				body: parsed.body,
				text,
				failed: parsed.body.startsWith(TOOL_ERROR_PREFIX),
				range: rangeMatch ? `${rangeMatch[1]}-${rangeMatch[2]}` : undefined,
				stub: parsed.body.startsWith(UNCHANGED_STUB),
				fullEcho: parsed.body.includes("<final_file_content") && !parsed.body.includes(PARTIAL_EDIT_MARKER),
				label: parsed.label,
			})
		})
	}
	return { all, touched }
}

/** Сообщения ассистента, в которых число отмеченных пунктов task_progress выросло */
export function findDoneStepIndices(messages: Anthropic.Messages.MessageParam[]): number[] {
	const events: number[] = []
	let checked = 0
	messages.forEach((message, i) => {
		if (message.role !== "assistant") {
			return
		}
		const progress = extractTaskProgress(message)
		if (progress === null) {
			return
		}
		const count = (progress.match(/^\s*-\s*\[x\]/gim) ?? []).length
		if (count > checked) {
			events.push(i)
		}
		checked = count
	})
	return events
}

function extractTaskProgress(message: Anthropic.Messages.MessageParam): string | null {
	const parts: string[] = []
	if (typeof message.content === "string") {
		parts.push(message.content)
	} else {
		for (const block of message.content) {
			if (block.type === "text") {
				parts.push(block.text)
			} else if (block.type === "tool_use" && block.input && typeof block.input === "object") {
				const tp = (block.input as Record<string, unknown>).task_progress
				if (typeof tp === "string") {
					parts.push(`<task_progress>${tp}</task_progress>`)
				}
			}
		}
	}
	const joined = parts.join("\n")
	const matches = [...joined.matchAll(/<task_progress>([\s\S]*?)<\/task_progress>/g)]
	return matches.length > 0 ? matches[matches.length - 1][1] : null
}

/** Пути, которые перечитали вскоре после подрезки: до конца задачи правила их не трогают */
export function findRereadPaths(messages: Anthropic.Messages.MessageParam[], records: TrimRecord[]): Set<string> {
	const result = new Set<string>()
	const reads = collectToolResults(messages, 0, () => false).all.filter((r) => READ_TOOLS.has(r.tool) && r.path && !r.failed && !r.stub)
	for (const record of records) {
		if (!READ_TOOLS.has(record.tool) || !record.target) {
			continue
		}
		const path = normalizePath(record.target)
		const reread = reads.some(
			(r) =>
				r.messageIndex >= record.historyLength &&
				r.messageIndex < record.historyLength + REREAD_WINDOW_MESSAGES &&
				samePath(r.path!, path),
		)
		if (reread) {
			result.add(path)
		}
	}
	return result
}

function turnsAfter(messageIndex: number, length: number): number {
	return Math.floor((length - 1 - messageIndex) / 2)
}

function formatK(tokens: number): string {
	return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens)
}

const REASONS: Record<TrimRule, string> = {
	"stale-read": "a newer read of this file is below",
	"edited-read": "the file was edited after this read",
	"old-output": "old command output",
	"old-search": "old search result",
	"done-step": "its task_progress step is done",
	released: "released by you",
}

function stubHeader(info: ToolResultInfo, rule: TrimRule, tokens: number): string {
	const what = info.target ? `${info.tool} ${info.target}` : info.tool
	const id = info.label ? ` · ${info.label}` : ""
	return `${TRIM_STUB_PREFIX}${id} · ${what} · ${formatK(tokens)} · reason: ${REASONS[rule]}]`
}

function buildReplacement(info: ToolResultInfo, rule: TrimRule, tokens: number): string {
	const head = `${info.header}\n${stubHeader(info, rule, tokens)}`
	if (rule === "old-output") {
		const lines = info.body.split("\n")
		if (lines.length > OUTPUT_KEEP_HEAD + OUTPUT_KEEP_TAIL) {
			const cut = lines.length - OUTPUT_KEEP_HEAD - OUTPUT_KEEP_TAIL
			return `${head}\nFirst and last lines kept; ${cut} lines in between removed. Run the command again if you need the full output.\n${lines
				.slice(0, OUTPUT_KEEP_HEAD)
				.join("\n")}\n…\n${lines.slice(-OUTPUT_KEEP_TAIL).join("\n")}`
		}
		return `${head}\nOutput removed. Run the command again if you need it.`
	}
	if (rule === "old-search") {
		const lines = info.body.split("\n")
		const rest = lines.length - SEARCH_KEEP_LINES
		if (rest > 0) {
			return `${head}\nFirst ${SEARCH_KEEP_LINES} lines kept, ${rest} more removed. Search again if you need them.\n${lines.slice(0, SEARCH_KEEP_LINES).join("\n")}`
		}
		return `${head}\nResult removed. Search again if you need it.`
	}
	return `${head}\nContent removed from context. Do not rely on memory of it; read the file again with read_file before working with it.`
}

export interface FindTrimOptions {
	level: TrimLevel
	/** Первое сообщение после удалённого диапазона (или 2) */
	startIndex: number
	/** Блок уже изменён (оптимизатором чтений, прежней подрезкой или «Вернуть») */
	isTouched: (messageIndex: number, blockIndex: number) => boolean
	/** Пути, исключённые из правил (перечитаны после подрезки) */
	excludedPaths?: Set<string>
}

/** Кандидаты на подрезку для уровня. Пусто для NONE. */
export function findTrimCandidates(messages: Anthropic.Messages.MessageParam[], opts: FindTrimOptions): TrimCandidate[] {
	if (opts.level === TrimLevel.NONE) {
		return []
	}
	const all = opts.level >= TrimLevel.HARD
	const length = messages.length
	const protectedFrom = length - PROTECTED_TAIL_MESSAGES
	const startIndex = Math.max(opts.startIndex, 2)
	const { all: results, touched } = collectToolResults(messages, startIndex, opts.isTouched)
	const excluded = opts.excludedPaths ?? new Set<string>()
	const isExcluded = (path?: string) => !!path && [...excluded].some((p) => samePath(p, path))
	const doneSteps = all ? findDoneStepIndices(messages) : []

	const candidates: TrimCandidate[] = []
	const picked = new Set<string>()
	const add = (info: ToolResultInfo, rule: TrimRule) => {
		const key = `${info.messageIndex}:${info.blockIndex}`
		if (picked.has(key)) {
			return
		}
		const tokensBefore = estimateTokens(info.text)
		if (tokensBefore < MIN_TOKENS[rule]) {
			return
		}
		const replacement = buildReplacement(info, rule, tokensBefore)
		const tokensAfter = estimateTokens(replacement)
		if (tokensAfter >= tokensBefore) {
			return
		}
		picked.add(key)
		candidates.push({
			messageIndex: info.messageIndex,
			blockIndex: info.blockIndex,
			rule,
			tool: info.tool,
			target: info.target,
			tokensBefore,
			replacement,
			tokensAfter,
		})
	}

	for (const info of results) {
		if (info.messageIndex >= protectedFrom || touched.has(`${info.messageIndex}:${info.blockIndex}`) || info.failed) {
			continue
		}
		const later = results.filter((r) => r.messageIndex > info.messageIndex && !r.failed)

		if (READ_TOOLS.has(info.tool) && info.path && !info.stub && !isExcluded(info.path)) {
			const samePathLater = later.filter((r) => r.path && samePath(r.path, info.path!))
			// R1: перекрыто более поздним чтением (полным или тем же диапазоном) или правкой с полным эхом файла
			const superseded = samePathLater.some(
				(r) =>
					(READ_TOOLS.has(r.tool) && !r.stub && (r.range === undefined || r.range === info.range)) ||
					(EDIT_TOOLS.has(r.tool) && r.fullEcho),
			)
			if (superseded) {
				add(info, "stale-read")
				continue
			}
			if (all && samePathLater.some((r) => EDIT_TOOLS.has(r.tool))) {
				add(info, "edited-read")
				continue
			}
			// R4: чтение внутри шага плана, отмеченного выполненным; после шага файл не трогали
			if (all) {
				const doneAt = doneSteps.find((d) => d > info.messageIndex)
				const touchedAfter = samePathLater.some((r) => doneAt !== undefined && r.messageIndex > doneAt)
				if (doneAt !== undefined && doneAt < protectedFrom && !touchedAfter) {
					add(info, "done-step")
				}
			}
			continue
		}

		if (!all || turnsAfter(info.messageIndex, length) < OLD_AFTER_TURNS) {
			continue
		}
		if (COMMAND_TOOLS.has(info.tool)) {
			add(info, "old-output")
		} else if (SEARCH_TOOLS.has(info.tool)) {
			add(info, "old-search")
		}
	}
	return candidates
}

export function levelFor(usedTokens: number, thresholdTokens: number): TrimLevel {
	if (thresholdTokens <= 0) {
		return TrimLevel.NONE
	}
	if (usedTokens >= thresholdTokens) {
		return TrimLevel.LIMIT
	}
	if (usedTokens >= thresholdTokens * TRIM_HARD_RATIO) {
		return TrimLevel.HARD
	}
	if (usedTokens >= thresholdTokens * TRIM_SOFT_RATIO) {
		return TrimLevel.SOFT
	}
	return TrimLevel.NONE
}

/**
 * Применять ли найденное сейчас: пересечение порога вверх или ≥ T — сразу;
 * иначе не чаще раза в TRIM_MIN_REQUESTS_BETWEEN запросов и только если экономия того стоит.
 */
export function shouldApplyBatch(args: {
	level: TrimLevel
	lastLevel: TrimLevel
	requestsSinceLast: number
	savedTokens: number
}): boolean {
	if (args.level === TrimLevel.NONE || args.savedTokens <= 0) {
		return false
	}
	if (args.level === TrimLevel.LIMIT) {
		return true
	}
	if (args.savedTokens < TRIM_MIN_BATCH_TOKENS) {
		return false
	}
	return args.level > args.lastLevel || args.requestsSinceLast >= TRIM_MIN_REQUESTS_BETWEEN
}

// ==================== Этапы 2–3: метки, список «# Context», release ====================

/** Следующий номер метки: на единицу больше самого большого в истории (переживает перезапуск задачи) */
export function nextLabelNumber(messages: Anthropic.Messages.MessageParam[]): number {
	let max = 0
	for (const message of messages) {
		if (message.role !== "user" || !Array.isArray(message.content)) {
			continue
		}
		for (const block of message.content) {
			const text = getBlockText(block)
			if (!text || !text.includes("[ctx:r")) {
				continue
			}
			for (const m of text.matchAll(LABEL_ANYWHERE)) {
				max = Math.max(max, Number(m[1]))
			}
		}
	}
	return max + 1
}

/** Метка для текста результата инструмента или undefined, если блок мелкий */
export function labelFor(resultText: string, labelNumber: number): string | undefined {
	const tokens = estimateTokens(resultText)
	if (tokens < LABEL_MIN_TOKENS) {
		return undefined
	}
	return `[ctx:r${labelNumber} · ${formatK(tokens)}]`
}

export interface ReleaseRequest {
	id: string
	note?: string
}

/** Разбор release="r12: заметка; r18: заметка" (разделители — «;» или перевод строки) */
export function parseReleaseParam(value: string | undefined): ReleaseRequest[] {
	if (!value) {
		return []
	}
	const result: ReleaseRequest[] = []
	const seen = new Set<string>()
	for (const part of value.split(/[;\n]+/)) {
		const m = part.trim().match(/^\[?(?:ctx:)?(r\d+)\]?\s*[:—-]?\s*([\s\S]*)$/i)
		if (!m) {
			continue
		}
		const id = m[1].toLowerCase()
		if (seen.has(id)) {
			continue
		}
		seen.add(id)
		const note = m[2].trim().slice(0, 200)
		result.push({ id, note: note || undefined })
		if (result.length >= MAX_RELEASE_IDS) {
			break
		}
	}
	return result
}

function releasedReplacement(info: ToolResultInfo, tokens: number, note?: string): string {
	const head = `${info.header}\n${stubHeader(info, "released", tokens)}`
	const noteLine = note ? `\nYour note: ${note}` : ""
	return `${head}${noteLine}\nFull content removed from context. If you need it again, read the file or run the command again.`
}

export interface ReleaseResolution {
	candidates: TrimCandidate[]
	/** Пока нельзя: блок в последних 3 ходах — остаются в очереди */
	waiting: ReleaseRequest[]
	/** Не найдены, уже убраны или неприкосновенны — отбрасываются */
	dropped: ReleaseRequest[]
}

/** Блоки, которые модель попросила освободить: заглушка с её заметкой вместо текста */
export function resolveReleases(
	messages: Anthropic.Messages.MessageParam[],
	releases: ReleaseRequest[],
	opts: { startIndex: number; isTouched: (messageIndex: number, blockIndex: number) => boolean; excludedPaths?: Set<string> },
): ReleaseResolution {
	const resolution: ReleaseResolution = { candidates: [], waiting: [], dropped: [] }
	if (releases.length === 0) {
		return resolution
	}
	// [SKYCODE] Модель решила сама, и её заметка остаётся на месте блока, — поэтому защиты «последних
	// 3 ходов» здесь нет: иначе блок, освобождённый сразу после чтения, ждал бы в очереди и в живом
	// тесте так и не освободился. Метку модель видит только в уже записанном результате, так что
	// освободить можно лишь то, что лежит в истории.
	const protectedFrom = messages.length - RELEASE_PROTECTED_TAIL_MESSAGES
	const { all, touched } = collectToolResults(messages, Math.max(opts.startIndex, 2), opts.isTouched)
	for (const request of releases) {
		const info = all.find((r) => r.label === request.id)
		if (!info || info.failed || info.stub || touched.has(`${info.messageIndex}:${info.blockIndex}`) || EDIT_TOOLS.has(info.tool) || (info.path && [...(opts.excludedPaths ?? [])].some(p => samePath(p, info.path!)))) {
			resolution.dropped.push(request)
			continue
		}
		// Require a nontrivial reminder, not just a label or an empty acknowledgement.
		const note = request.note?.trim().replace(/\s+/g, " ")
		if (!note || note.length < 12 || /^(?:read|done|ok|not needed|прочитан[оа]?|готово|не нужно|запомнил)[.! ]*$/i.test(note)) {
			resolution.dropped.push(request)
			continue
		}
		if (info.messageIndex >= protectedFrom) {
			resolution.waiting.push(request)
			continue
		}
		const tokensBefore = estimateTokens(info.text)
		const replacement = releasedReplacement(info, tokensBefore, note)
		const tokensAfter = estimateTokens(replacement)
		if (tokensAfter >= tokensBefore) {
			resolution.dropped.push(request)
			continue
		}
		resolution.candidates.push({
			messageIndex: info.messageIndex,
			blockIndex: info.blockIndex,
			rule: "released",
			tool: info.tool,
			target: info.target,
			tokensBefore,
			replacement,
			tokensAfter,
			note,
		})
	}
	return resolution
}

export interface LedgerEntry {
	id: string
	tool: string
	target: string
	tokens: number
	turnsAgo: number
}

/** Самые крупные помеченные блоки, которые модель может освободить (без последних 3 ходов и правок) */
export function findLedgerEntries(
	messages: Anthropic.Messages.MessageParam[],
	opts: { startIndex: number; isTouched: (messageIndex: number, blockIndex: number) => boolean; exclude?: Set<string>; excludedPaths?: Set<string> },
): LedgerEntry[] {
	const protectedFrom = messages.length - PROTECTED_TAIL_MESSAGES
	const { all, touched } = collectToolResults(messages, Math.max(opts.startIndex, 2), opts.isTouched)
	return all
		.filter(
			(r) =>
				r.label && !r.failed && !r.stub &&
				!(r.path && [...(opts.excludedPaths ?? [])].some(p => samePath(p, r.path!))) &&
				r.messageIndex < protectedFrom &&
				!touched.has(`${r.messageIndex}:${r.blockIndex}`) &&
				!EDIT_TOOLS.has(r.tool) &&
				!opts.exclude?.has(r.label),
		)
		.map((r) => ({
			id: r.label!,
			tool: r.tool,
			target: r.target,
			tokens: estimateTokens(r.text),
			turnsAgo: turnsAfter(r.messageIndex, messages.length),
		}))
		.sort((a, b) => b.tokens - a.tokens)
		.slice(0, LEDGER_MAX_ENTRIES)
}

/** Секция «# Context» для environment_details: только с 0,6 T и если есть что освобождать */
export function formatLedger(entries: LedgerEntry[], usedTokens: number, thresholdTokens: number): string {
	if (entries.length === 0) {
		return ""
	}
	const lines = entries.map((e) => {
		const target = e.target.length > 60 ? `${e.target.slice(0, 60)}…` : e.target
		// без «N ходов назад»: иначе секция менялась бы каждый ход и уходила заново
		return `- ${e.id} ${e.tool}${target ? ` ${target}` : ""} ${formatK(e.tokens)}`
	})
	return [
		"# Context",
		`About ${Math.round((usedTokens / Math.max(thresholdTokens, 1)) * 10) * 10}% of the space before auto-compact is used. Largest blocks you can release:`,
		...lines,
		'To free context, add release="r12: <what to remember>; r18: <note>" to your next tool call. Include concrete findings or relationships to remember (at least 12 characters); generic acknowledgements are rejected. Release only what you no longer need.',
	].join("\n")
}
