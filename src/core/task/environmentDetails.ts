
import * as vscode from "vscode"
import * as path from "path"
import pWaitFor from "p-wait-for"
import { getContextWindowInfo } from "@core/context/context-management/context-window-utils"
import { extractChangelog } from "@core/context/SessionChangelog"
import { isMultiRootEnabled } from "@core/workspace/multi-root-utils"
import type { WorkspaceRootManager } from "@core/workspace/WorkspaceRootManager"
import { formatResponse } from "@core/prompts/responses"
import { getSavedSkycodeMessages, } from "@core/storage/disk"
import type { SkycodeIgnoreController } from "@core/ignore/SkycodeIgnoreController"
import type { FileContextTracker } from "@core/context/context-tracking/FileContextTracker"
import type { ITerminalManager } from "@integrations/terminal/types"
import { listFiles } from "@services/glob/list-files"
import { RepoMap } from "@services/repo-map/RepoMap"
import { findLast } from "@shared/array"
import { combineApiRequests } from "@shared/combineApiRequests"
import { combineCommandSequences } from "@shared/combineCommandSequences"
import type { SkycodeMessage } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import type { Mode } from "@shared/storage/types"
import { isClaude4PlusModelFamily, isGPT5ModelFamily } from "@utils/model-utils"
import { arePathsEqual, getDesktopDir } from "@utils/path"
import { filterExistingFiles } from "@utils/tabFiltering"
import { HostProvider } from "@/hosts/host-provider"
import type { ApiHandler } from "@core/api"
import type { StateManager } from "@core/storage/StateManager"
import type { MessageStateHandler } from "./message-state"
import { detectAvailableCliTools } from "./utils"
import {
	capTerminalOutput,
	deletedRangeToKey,
	ENV_TIME_INTERVAL_MS,
	type EnvSectionCache,
	type EnvSectionInput,
	selectEnvSections,
} from "./environmentDetailsDiff"

export interface EnvironmentDetailsContext {
	cwd: string
	taskId: string
	taskState: {
		didEditFile: boolean
		conversationHistoryDeletedRange?: [number, number]
		/** [SKYCODE] Кэш отправленных секций (см. environmentDetailsDiff). */
		envDetailsCache?: EnvSectionCache
		/** [SKYCODE] Счётчик перезаписей истории (TaskState.historyGeneration). */
		historyGeneration?: number
	}
	stateManager: StateManager
	/** [SKYCODE] Режим задачи (у каждой вкладки свой), а не глобальный. */
	getMode: () => Mode
	terminalManager: ITerminalManager
	skycodeIgnoreController: SkycodeIgnoreController
	fileContextTracker: FileContextTracker
	workspaceManager?: WorkspaceRootManager
	messageStateHandler: MessageStateHandler
	api: ApiHandler
	backgroundCommandSummary?: string
	/**
	 * [SKYCODE] Правила пользователя с `priority: critical`, уже усечённые.
	 * Печатаются рядом с `# Current Mode`: напоминание о режиме стоит возле последней реплики
	 * пользователя, а правила — один раз в конце системного промпта, и при конфликте модель
	 * выбирала то, что ближе. Теперь критичные правила так же близко.
	 */
	criticalRulesReminder?: string
	/** [SKYCODE] Напоминание про remember — только в сообщениях с новыми словами пользователя */
	memoryReminder?: string
	/** [SKYCODE] Секция «# Context» подрезки контекста (contextTrim.ts) — с 0,6 порога автосжатия */
	contextLedger?: string
}

function formatWorkspaceRootsSection(ctx: EnvironmentDetailsContext): string {
	const multiRootEnabled = isMultiRootEnabled(ctx.stateManager)
	const roots = ctx.workspaceManager?.getRoots() ?? []

	if (!multiRootEnabled || roots.length <= 1) {
		return ""
	}

	let section = "\n\n# Workspace Roots"
	for (const root of roots) {
		const name = root.name || path.basename(root.path)
		const vcs = root.vcs ? ` (${String(root.vcs)})` : ""
		section += `\n- ${name}: ${root.path}${vcs}`
	}

	const primary = ctx.workspaceManager!.getPrimaryRoot()
	const primaryName = getPrimaryWorkspaceName(ctx, primary)
	section += `\n\nPrimary workspace: ${primaryName}`
	return section
}

function getPrimaryWorkspaceName(
	ctx: EnvironmentDetailsContext,
	primary?: ReturnType<WorkspaceRootManager["getRoots"]>[0],
): string {
	if (primary?.name) { return primary.name }
	if (primary?.path) { return path.basename(primary.path) }
	return path.basename(ctx.cwd)
}

function formatFileDetailsHeader(ctx: EnvironmentDetailsContext): string {
	const multiRootEnabled = isMultiRootEnabled(ctx.stateManager)
	const roots = ctx.workspaceManager?.getRoots() || []

	if (multiRootEnabled && roots.length > 1) {
		const primary = ctx.workspaceManager?.getPrimaryRoot()
		const primaryName = getPrimaryWorkspaceName(ctx, primary)
		return `\n\n# Current Working Directory (Primary: ${primaryName}) Files\n`
	}
	return `\n\n# Current Working Directory (${ctx.cwd.toPosix()}) Files\n`
}

export async function buildEnvironmentDetails(
	ctx: EnvironmentDetailsContext,
	includeFileDetails: boolean = false,
): Promise<string> {
	const host = await HostProvider.env.getHostVersion({})
	let details = ""

	const currentMode = ctx.getMode()
	if (currentMode === "chat") {
		const now = new Date()
		const formatter = new Intl.DateTimeFormat(undefined, {
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
			second: "numeric",
			hour12: true,
		})
		const timeZone = formatter.resolvedOptions().timeZone
		const timeZoneOffset = -now.getTimezoneOffset() / 60
		const timeZoneOffsetStr = `${timeZoneOffset >= 0 ? "+" : ""}${timeZoneOffset}:00`
		details += `# Current Time\n${formatter.format(now)} (${timeZone}, UTC${timeZoneOffsetStr})`
		details += "\n\n# Current Mode"
		details += "\nCHAT MODE (conversational - answer from knowledge, use tools ONLY if user explicitly asks)"
		return `<environment_details>\n${details.trim()}\n</environment_details>`
	}

	// [SKYCODE] Секции собираем списком: неизменившиеся с прошлого раза пропускаем (selectEnvSections).
	const items: EnvSectionInput[] = []
	const addCached = (key: string, body: string, opts: Partial<EnvSectionInput> = {}) => {
		items.push({ key, body, ...opts })
	}
	const addAlways = (body: string) => {
		items.push({ key: `dyn${items.length}`, body, always: true })
	}

	addCached("roots", formatWorkspaceRootsSection(ctx))

	details = `\n\n# ${host.platform} Visible Files`
	const rawVisiblePaths = (await HostProvider.window.getVisibleTabs({})).paths
	const filteredVisiblePaths = await filterExistingFiles(rawVisiblePaths)
	const visibleFilePaths = filteredVisiblePaths.map((absolutePath) => path.relative(ctx.cwd, absolutePath))
	const allowedVisibleFiles = ctx.skycodeIgnoreController
		.filterPaths(visibleFilePaths)
		.map((p) => p.toPosix())
		.join("\n")
	details += allowedVisibleFiles ? `\n${allowedVisibleFiles}` : "\n(No visible files)"
	addCached("visible", details)

	details = `\n\n# ${host.platform} Open Tabs`
	const rawOpenTabPaths = (await HostProvider.window.getOpenTabs({})).paths
	const filteredOpenTabPaths = await filterExistingFiles(rawOpenTabPaths)
	const openTabPaths = filteredOpenTabPaths.map((absolutePath) => path.relative(ctx.cwd, absolutePath))
	const allowedOpenTabs = ctx.skycodeIgnoreController
		.filterPaths(openTabPaths)
		.map((p) => p.toPosix())
		.join("\n")
	details += allowedOpenTabs ? `\n${allowedOpenTabs}` : "\n(No open tabs)"
	addCached("tabs", details)

	const busyTerminals = ctx.terminalManager.getTerminals(true)
	const inactiveTerminals = ctx.terminalManager.getTerminals(false)

	// [SKYCODE] Раньше тут ждали до 15с пока терминал "остынет" — рудимент от Cline,
	// нужный для блокирующего ask("command_output"). Теперь вывод стримится через say()
	// и уже попал в историю сообщений, ждать смысла нет.
	// Оставляем короткий 2с лимит на случай если процесс активно сыпет вывод прямо сейчас —
	// чтобы успеть забрать его в getUnretrievedOutput для environment details.
	if (busyTerminals.length > 0) {
		await pWaitFor(() => busyTerminals.every((t) => !ctx.terminalManager.isProcessHot(t.id)), {
			interval: 100,
			timeout: 2_000,
		}).catch(() => {})
	}

	ctx.taskState.didEditFile = false

	let terminalDetails = ""
	if (busyTerminals.length > 0) {
		terminalDetails += "\n\n# Actively Running Terminals"
		for (const busyTerminal of busyTerminals) {
			terminalDetails += `\n## Original command: \`${busyTerminal.lastCommand}\``
			const newOutput = ctx.terminalManager.getUnretrievedOutput(busyTerminal.id)
			if (newOutput) {
				terminalDetails += `\n### New Output\n${capTerminalOutput(newOutput)}`
			}
		}
	}
	if (inactiveTerminals.length > 0) {
		const inactiveTerminalOutputs = new Map<number, string>()
		for (const inactiveTerminal of inactiveTerminals) {
			const newOutput = ctx.terminalManager.getUnretrievedOutput(inactiveTerminal.id)
			if (newOutput) {
				inactiveTerminalOutputs.set(inactiveTerminal.id, newOutput)
			}
		}
		if (inactiveTerminalOutputs.size > 0) {
			terminalDetails += "\n\n# Inactive Terminals"
			for (const [terminalId, newOutput] of inactiveTerminalOutputs) {
				const inactiveTerminal = inactiveTerminals.find((t) => t.id === terminalId)
				if (inactiveTerminal) {
					terminalDetails += `\n## ${inactiveTerminal.lastCommand}`
					terminalDetails += `\n### New Output\n${capTerminalOutput(newOutput)}`
				}
			}
		}
	}
	addAlways(terminalDetails)

	let userTerminalsDetails = ""
	try {
		const allVscodeTerminals = vscode.window.terminals
		const userTerminals = allVscodeTerminals.filter((t) => {
			const creationOptions = t.creationOptions as vscode.TerminalOptions | undefined
			return !creationOptions?.env?.SKYCODE_ACTIVE
		})
		if (userTerminals.length > 0) {
			userTerminalsDetails += "\n\n# User Terminals"
			for (const terminal of userTerminals) {
				const name = terminal.name || "Terminal"
				const cwd = (terminal as any).shellIntegration?.cwd?.fsPath
				const cwdInfo = cwd ? ` (cwd: ${path.relative(ctx.cwd, cwd) || "."})` : ""
				userTerminalsDetails += `\n- ${name}${cwdInfo}`
			}
		}
	} catch {
		// Silently ignore errors accessing user terminals
	}
	addCached("userTerminals", userTerminalsDetails)

	if (ctx.backgroundCommandSummary) {
		addAlways(`\n\n# Background Commands\n${ctx.backgroundCommandSummary}`)
	}

	const recentlyModifiedFiles = ctx.fileContextTracker.getAndClearRecentlyModifiedFiles()
	if (recentlyModifiedFiles.length > 0) {
		let modified =
			"\n\n# Recently Modified Files\nThese files have been modified since you last accessed them (file was just edited so you may need to re-read it before editing):"
		for (const filePath of recentlyModifiedFiles) {
			modified += `\n${filePath}`
		}
		addAlways(modified)
	}

	const now = new Date()
	const formatter = new Intl.DateTimeFormat(undefined, {
		year: "numeric",
		month: "numeric",
		day: "numeric",
		hour: "numeric",
		minute: "numeric",
		second: "numeric",
		hour12: true,
	})
	const timeZone = formatter.resolvedOptions().timeZone
	const timeZoneOffset = -now.getTimezoneOffset() / 60
	const timeZoneOffsetStr = `${timeZoneOffset >= 0 ? "+" : ""}${timeZoneOffset}:00`
	// [SKYCODE] Время — на первом ходу и затем не чаще раза в 10 минут
	// [SKYCODE] Подрезка контекста: крупные блоки, которые модель может освободить (release)
	if (ctx.contextLedger) {
		addCached("contextLedger", `\n\n${ctx.contextLedger}`)
	}

	addCached("time", `\n\n# Current Time\n${formatter.format(now)} (${timeZone}, UTC${timeZoneOffsetStr})`, {
		minIntervalMs: ENV_TIME_INTERVAL_MS,
	})

	details = ""
	if (includeFileDetails) {
		try {
			const taskHistory = ctx.stateManager.getGlobalStateKey("taskHistory")
			if (taskHistory && taskHistory.length > 0) {
				const previousTask = taskHistory.find((t: HistoryItem) => t.id !== ctx.taskId)
				if (previousTask) {
					const previousMessages = await getSavedSkycodeMessages(previousTask.id)
					if (previousMessages.length > 0) {
						const changelog = extractChangelog(previousMessages)
						if (changelog) {
							details += changelog
						}
					}
				}
			}
		} catch {
			// Silently ignore changelog loading errors
		}
	}

	if (includeFileDetails) {
		details += formatFileDetailsHeader(ctx)
		const isDesktop = arePathsEqual(ctx.cwd, getDesktopDir())
		if (isDesktop) {
			details += "(Desktop files not shown automatically. Use list_files to explore if needed.)"
		} else {
			const [files, didHitLimit] = await listFiles(ctx.cwd, true, 200)
			const result = formatResponse.formatFilesList(ctx.cwd, files, didHitLimit, ctx.skycodeIgnoreController)
			details += result

			// [SKYCODE] Карта репозитория: самые важные файлы и их объявления (tree-sitter,
			// без векторного индекса). Не задерживает задачу — если карта ещё строится, её
			// просто нет в этом сообщении, а codebase_search всё равно работает.
			try {
				const overview = await RepoMap.for(ctx.cwd).overviewForPrompt()
				if (overview) {
					details +=
						"\n\n# Repository Map (most-referenced files and their declarations; line: declaration)\n" +
						"Use codebase_search to find more symbols, then read_file the exact lines.\n" +
						overview
				}
			} catch {
				// карта — подсказка, без неё задача работает как раньше
			}
		}

		if (ctx.workspaceManager) {
			const workspacesJson = await ctx.workspaceManager.buildWorkspacesJson()
			if (workspacesJson) {
				details += `\n\n# Workspace Configuration\n${workspacesJson}`
			}
		}

		const availableCliTools = await detectAvailableCliTools()
		if (availableCliTools.length > 0) {
			details += `\n\n# Detected CLI Tools\nThese are some of the tools on the user's machine, and may be useful if needed to accomplish the task: ${availableCliTools.join(", ")}. This list is not exhaustive, and other tools may be available.`
		}
	}

	addAlways(details)
	details = ""

	const { contextWindow } = getContextWindowInfo(ctx.api)

	const getTotalTokensFromApiReqMessage = (msg: SkycodeMessage) => {
		if (!msg.text) { return 0 }
		try {
			const { tokensIn, tokensOut, cacheWrites, cacheReads } = JSON.parse(msg.text)
			return (tokensIn || 0) + (tokensOut || 0) + (cacheWrites || 0) + (cacheReads || 0)
		} catch (_e) {
			return 0
		}
	}

	const skycodeMessages = ctx.messageStateHandler.getSkycodeMessages()
	const modifiedMessages = combineApiRequests(combineCommandSequences(skycodeMessages.slice(1)))
	const lastApiReqMessage = findLast(modifiedMessages, (msg) => {
		if (msg.say !== "api_req_started") { return false }
		return getTotalTokensFromApiReqMessage(msg) > 0
	})

	const lastApiReqTotalTokens = lastApiReqMessage ? getTotalTokensFromApiReqMessage(lastApiReqMessage) : 0
	const usagePercentage = Math.round((lastApiReqTotalTokens / contextWindow) * 100)

	const currentModelId = ctx.api.getModel().id
	const isNextGenModel = isClaude4PlusModelFamily(currentModelId) || isGPT5ModelFamily(currentModelId)

	let shouldShowContextWindow = true
	if (isNextGenModel) {
		const autoCondenseThreshold =
			(ctx.stateManager.getGlobalSettingsKey("autoCondenseThreshold") as number | undefined) ?? 0.75
		const displayThreshold = autoCondenseThreshold - 0.15
		const currentUsageRatio = lastApiReqTotalTokens / contextWindow
		shouldShowContextWindow = currentUsageRatio >= displayThreshold
	}

	if (shouldShowContextWindow) {
		details += "\n\n# Context Window Usage"
		details += `\n${lastApiReqTotalTokens.toLocaleString()} / ${(contextWindow / 1000).toLocaleString()}K tokens used (${usagePercentage}%)`
	}

	// Контекст и режим короткие и важные — шлём на каждом ходу
	addAlways(details)
	details = "\n\n# Current Mode"
	const mode = ctx.getMode()
	switch (mode) {
		case "plan":
			details += "\nPLAN MODE\n" + formatResponse.planModeInstructions()
			break
		case "ask":
			details += "\nASK MODE (read-only - no file modifications or commands allowed)"
			break
		case "debug":
			details += "\nDEBUG MODE (systematic debugging: gather evidence → hypothesize → test → fix)"
			break
		case "chat":
			details += "\nCHAT MODE (conversational - answer from knowledge, use tools ONLY if user explicitly asks)"
			break
		default:
			details += "\nACT MODE"
			break
	}

	// [SKYCODE] Сразу после режима — критичные правила пользователя. Порядок важен: правило
	// должно стоять ПОСЛЕ названия режима, чтобы при конфликте последним прочитанным было оно.
	if (ctx.criticalRulesReminder) {
		details += `\n\n# User's Critical Rules (always apply, including in the mode above)\n${ctx.criticalRulesReminder}`
	}
	if (ctx.memoryReminder) {
		details += `\n\n${ctx.memoryReminder}`
	}

	addAlways(details)

	const { texts, cache } = selectEnvSections(
		items,
		ctx.taskState.envDetailsCache,
		// [SKYCODE] generation: история переписана (откат/правка) — прежние секции в контексте могли пропасть
		`${deletedRangeToKey(ctx.taskState.conversationHistoryDeletedRange)}|g${ctx.taskState.historyGeneration ?? 0}`,
		Date.now(),
		includeFileDetails,
	)
	ctx.taskState.envDetailsCache = cache
	const body = items.map((i) => texts.get(i.key) ?? "").join("")

	return `<environment_details>\n${body.trim()}\n</environment_details>`
}
