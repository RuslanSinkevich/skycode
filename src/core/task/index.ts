import { setTimeout as setTimeoutPromise } from "node:timers/promises"
import { ApiHandler, ApiProviderInfo, buildApiHandler } from "@core/api"
import { ApiStream } from "@core/api/transform/stream"
import { recordLlmProtocolResult } from "@core/api/transform/llm-request-metrics"
import { AssistantMessageContent, parseAssistantMessageV2, ToolUse } from "@core/assistant-message"
import { ContextManager } from "@core/context/context-management/ContextManager"
import { checkContextWindowExceededError } from "@core/context/context-management/context-error-handling"
import { EnvironmentContextTracker } from "@core/context/context-tracking/EnvironmentContextTracker"
import { FileContextTracker } from "@core/context/context-tracking/FileContextTracker"
import { ModelContextTracker } from "@core/context/context-tracking/ModelContextTracker"
import {
	getGlobalSkycodeRules,
	getLocalSkycodeRules,
	refreshSkycodeRulesToggles,
} from "@core/context/instructions/user-instructions/skycode-rules"
import { sendPartialMessageEvent } from "@core/controller/ui/subscribeToPartialMessage"
import { getDiffSystem } from "@core/diff-v2"
import { getHooksEnabledSafe } from "@core/hooks/hooks-utils"
import { executePreCompactHookWithCleanup, HookCancellationError, HookExecution } from "@core/hooks/precompact-executor"
import { SkycodeIgnoreController } from "@core/ignore/SkycodeIgnoreController"
import { parseMentions } from "@core/mentions"
import { CommandPermissionController } from "@core/permissions"
import { summarizeTask } from "@core/prompts/contextManagement"
import { getRequestedWorkflowTools } from "@core/prompts/workflowTools"
import { formatResponse } from "@core/prompts/responses"
import { type ApiSlotLimiter, estimateApiRequestTokens } from "@core/session/ApiSlotLimiter"
import { ApprovalGate } from "@core/session/ApprovalGate"
import type { Session } from "@core/session/Session"
import { parseSlashCommands } from "@core/slash-commands"
import {
	ensureRulesDirectoryExists,
	ensureTaskDirectoryExists,
	GlobalFileNames,
	getSavedApiConversationHistory,
	getSavedSkycodeMessages,
} from "@core/storage/disk"
import { isMultiRootEnabled } from "@core/workspace/multi-root-utils"
import { WorkspaceRootManager } from "@core/workspace/WorkspaceRootManager"
import { DiffViewProvider } from "@integrations/editor/DiffViewProvider"
import { formatContentBlockToMarkdown } from "@integrations/misc/export-markdown"
import { processFilesIntoText } from "@integrations/misc/extract-text"
import { showSystemNotification } from "@integrations/notifications"
import { ITerminalManager } from "@integrations/terminal/types"
import { t } from "@/i18n/backend-i18n"
import { BrowserSession } from "@services/browser/BrowserSession"
import { UrlContentFetcher, type UrlContentFetcherContext } from "@services/browser/UrlContentFetcher"
import { McpHub } from "@services/mcp/McpHub"
import { ApiConfiguration } from "@shared/api"
import { findLast, findLastIndex } from "@shared/array"
import { EMPTY_RESPONSE_MESSAGE_PREFIX, planEmptyResponseRetry } from "@shared/emptyResponseRetry"
import { SkycodeApiReqCancelReason, SkycodeApiReqInfo, SkycodeAsk, SkycodeMessage, SkycodeSay } from "@shared/ExtensionMessage"
import { HistoryItem } from "@shared/HistoryItem"
import { getLanguageKey, LanguageDisplay } from "@shared/Languages"
import { USER_CONTENT_TAGS } from "@shared/messages/constants"
import { convertSkycodeMessageToProto } from "@shared/proto-conversions/skycode-message"
import { getApiSettingsMode, isReadOnlyMode, type Mode } from "@shared/storage/types"
import { SkycodeDefaultTool } from "@shared/tools"
import { isIntentionOnly, isTextOnlyAnswer } from "./textOnlyReply"
import { REPETITION_LOOP_NOTE, RepetitionLoopDetector } from "./repetitionLoop"
import { isTruncatedToolCall, TRUNCATED_TOOL_NOTE_PREFIX, truncatedToolNote } from "./truncatedToolCall"
import { getAutoCompactThresholdTokens } from "@core/context/context-management/context-window-utils"
import {
	formatLedger,
	levelFor,
	shouldApplyBatch,
	TRIM_HARD_RATIO,
	TRIM_SOFT_RATIO,
	type TrimCandidate,
	TrimLevel,
} from "@core/context/context-management/contextTrim"
import type { ContextTrimSayPayload } from "@shared/contextTrim"
import { SkycodeAskResponse } from "@shared/WebviewMessage"
import { getModelCapabilityTier, getSessionLimitsForModel, isGPT5ModelFamily, isLocalModel } from "@utils/model-utils"
import cloneDeep from "clone-deep"
import Mutex from "p-mutex"
import pWaitFor from "p-wait-for"
import * as path from "path"
import { ulid } from "ulid"
import type { SystemPromptContext } from "@/core/prompts/system-prompt"
import { getSystemPrompt } from "@/core/prompts/system-prompt"
import { MEMORY_REMINDER } from "@core/memory/memory"
import { MemoryStore } from "@core/memory/MemoryStore"
import { HostProvider } from "@/hosts/host-provider"
import { FileEditProvider } from "@/integrations/editor/FileEditProvider"
import {
	CommandExecutor,
	CommandExecutorCallbacks,
	FullCommandExecutorConfig,
	StandaloneTerminalManager,
} from "@/integrations/terminal"
import { SkycodeError, SkycodeErrorType } from "@/services/error"
import {
	SkycodeAssistantContent,
	SkycodeContent,
	SkycodeImageContentBlock,
	SkycodeMessageModelInfo,
	SkycodeStorageMessage,
	SkycodeTextContentBlock,
	SkycodeToolResponseContent,
	SkycodeUserContent,
} from "@/shared/messages"
import { ApiFormat } from "@/shared/proto/skycode/models"
import { Logger } from "@/shared/services/Logger"
import { getGitStatusCompact } from "@/utils/git"
import { RuleContextBuilder } from "../context/instructions/user-instructions/RuleContextBuilder"
import { ensureLocalSkycodeDirExists, type RuleStateHost } from "../context/instructions/user-instructions/rule-helpers"
import { discoverSkills, getAvailableSkills } from "../context/instructions/user-instructions/skills"
import { refreshWorkflowToggles } from "../context/instructions/user-instructions/workflows"
import { executeHook } from "../hooks/hook-executor"
import { StateManager } from "../storage/StateManager"
import { buildEnvironmentDetails } from "./environmentDetails"
import { FocusChainManager } from "./focus-chain"
import { MessageStateHandler } from "./message-state"
import { StreamResponseHandler } from "./StreamResponseHandler"
import { TaskState } from "./TaskState"
import { ToolExecutor } from "./ToolExecutor"
import { updateApiReqMsg } from "./utils"
import { buildUserFeedbackContent } from "./utils/buildUserFeedbackContent"

export type ToolResponse = SkycodeToolResponseContent

interface TaskController extends RuleStateHost {
	readonly context: UrlContentFetcherContext
	readonly activeTask: {
		readonly taskState: { autoRetryAttempts: number }
		handleWebviewAskResponse(response: SkycodeAskResponse, text?: string, images?: string[]): Promise<void>
	} | null | undefined
	updateBackgroundCommandState(
		isRunning: boolean,
		taskId: string,
	): ReturnType<NonNullable<CommandExecutorCallbacks["updateBackgroundCommandState"]>>
	toggleActModeForYoloMode(): Promise<boolean>
}

type TaskParams = {
	controller: TaskController
	mcpHub: McpHub
	updateTaskHistory: (historyItem: HistoryItem) => Promise<HistoryItem[]>
	postStateToWebview: () => Promise<void>
	reinitExistingTaskFromId: (taskId: string) => Promise<void>
	cancelTask: () => Promise<void>
	shellIntegrationTimeout: number
	terminalReuseEnabled: boolean
	terminalOutputLineLimit: number
	defaultTerminalProfile: string
	vscodeTerminalExecutionMode: "vscodeTerminal" | "backgroundExec"
	cwd: string
	stateManager: StateManager
	workspaceManager?: WorkspaceRootManager
	task?: string
	images?: string[]
	files?: string[]
	historyItem?: HistoryItem
	taskId: string
	// [SKYCODE] Общий на контроллер лимитер параллельных запросов к модели (без него — без ограничений)
	apiSlotLimiter?: ApiSlotLimiter
	onFirstApiResponse?: (task: Task, signal: AbortSignal) => void
}

export class Task {
	// Core task variables
	readonly taskId: string
	readonly ulid: string
	private taskIsFavorited?: boolean
	private cwd: string
	/** [SKYCODE] Папка проекта, к которой привязана задача (показывается у поля ввода) */
	get workingDirectory(): string {
		return this.cwd
	}
	private taskInitializationStartTime: number
	/**
	 * [SKYCODE] Правила, помеченные `priority: critical`, в усечённом виде.
	 * Повторяются в environment_details каждое сообщение — см. место их чтения ниже.
	 */
	private criticalRulesReminder?: string
	/**
	 * [SKYCODE] Набор условных правил, о котором уже сообщили в чат (имена через `|`).
	 * Нужен, чтобы «Применены условные правила» не повторялось на каждый запрос.
	 */
	private lastReportedConditionalRules?: string
	// [SKYCODE] Размеры последнего системного промпта и описаний инструментов (символы) — для разбивки контекста
	lastSystemPromptChars = 0
	lastToolsChars = 0

	taskState: TaskState

	/**
	 * ApprovalGate - Promise-based замена pWaitFor для ask/response.
	 * Каждый ask() создаёт Promise через approvalGate.waitForResponse(),
	 * handleWebviewAskResponse() резолвит через approvalGate.handleResponse().
	 */
	readonly approvalGate = new ApprovalGate()

	/**
	 * Обратная ссылка на Session (устанавливается из controller).
	 * Через неё Task обновляет Pipeline stage при смене стадий.
	 */
	private _session: Session | null = null

	get session(): Session | null {
		return this._session
	}

	setSession(session: Session | null): void {
		this._session = session
	}

	// ONE mutex for ALL state modifications to prevent race conditions
	private stateMutex = new Mutex()

	/**
	 * Execute function with exclusive lock on all task state
	 * Use this for ANY state modification to prevent races
	 */
	private async withStateLock<T>(fn: () => T | Promise<T>): Promise<T> {
		return await this.stateMutex.withLock(fn)
	}

	/**
	 * Atomically set active hook execution with mutex protection
	 * Prevents TOCTOU races when setting hook execution state
	 * PUBLIC: Exposed for ToolExecutor to use
	 */
	public async setActiveHookExecution(hookExecution: NonNullable<typeof this.taskState.activeHookExecution>): Promise<void> {
		await this.withStateLock(() => {
			this.taskState.activeHookExecution = hookExecution
		})
	}

	/**
	 * Atomically clear active hook execution with mutex protection
	 * Prevents TOCTOU races when clearing hook execution state
	 * PUBLIC: Exposed for ToolExecutor to use
	 */
	public async clearActiveHookExecution(): Promise<void> {
		await this.withStateLock(() => {
			this.taskState.activeHookExecution = undefined
		})
	}

	/**
	 * Atomically read active hook execution state with mutex protection
	 * Returns a snapshot of the current state to prevent TOCTOU races
	 * PUBLIC: Exposed for ToolExecutor to use
	 */
	public async getActiveHookExecution(): Promise<typeof this.taskState.activeHookExecution> {
		return await this.withStateLock(() => {
			return this.taskState.activeHookExecution
		})
	}

	// Core dependencies
	private controller: TaskParams["controller"]
	private mcpHub: McpHub

	// Service handlers
	api!: ApiHandler
	terminalManager: ITerminalManager
	private urlContentFetcher: UrlContentFetcher
	browserSession: BrowserSession
	contextManager: ContextManager
	private diffViewProvider: DiffViewProvider
	private skycodeIgnoreController: SkycodeIgnoreController
	private commandPermissionController: CommandPermissionController
	private toolExecutor: ToolExecutor
	/**
	 * Whether the task is using native tool calls.
	 * This is used to determine how we would format response.
	 * Example: We don't add noToolsUsed response when native tool call is used
	 * because of the expected format from the tool calls is different.
	 */
	private useNativeToolCalls: boolean = false
	private streamHandler: StreamResponseHandler

	private terminalExecutionMode: "vscodeTerminal" | "backgroundExec"

	// Metadata tracking
	private fileContextTracker: FileContextTracker
	private modelContextTracker: ModelContextTracker
	private environmentContextTracker: EnvironmentContextTracker

	// Focus Chain
	private FocusChainManager?: FocusChainManager

	// [SKYCODE] Режим агента принадлежит задаче (у каждой вкладки свой). Стартует с последнего выбранного
	// глобального режима; переключение режима в другой вкладке на эту задачу не влияет.
	private mode: Mode

	// [SKYCODE] Лимит параллельных запросов к модели: слот держим на время одного стрима.
	private apiSlotLimiter?: ApiSlotLimiter
	private apiSlotRelease?: () => void
	private onFirstApiResponse?: TaskParams["onFirstApiResponse"]
	private readonly abortController = new AbortController()

	// Callbacks
	private updateTaskHistory: (historyItem: HistoryItem) => Promise<HistoryItem[]>
	private postStateToWebview: () => Promise<void>
	private reinitExistingTaskFromId: (taskId: string) => Promise<void>
	private cancelTask: () => Promise<void>

	// Cache service
	private stateManager: StateManager

	// Message and conversation state
	messageStateHandler: MessageStateHandler

	// Workspace manager
	workspaceManager?: WorkspaceRootManager

	// Command executor for running shell commands (extracted from executeCommandTool)
	private commandExecutor!: CommandExecutor

	constructor(params: TaskParams) {
		const {
			controller,
			mcpHub,
			updateTaskHistory,
			postStateToWebview,
			reinitExistingTaskFromId,
			cancelTask,
			shellIntegrationTimeout,
			terminalReuseEnabled,
			terminalOutputLineLimit,
			defaultTerminalProfile,
			vscodeTerminalExecutionMode,
			cwd,
			stateManager,
			workspaceManager,
			task,
			images,
			files,
			historyItem,
			taskId,
			apiSlotLimiter,
		} = params

		this.mode = stateManager.getGlobalSettingsKey("mode")
		this.taskInitializationStartTime = performance.now()
		this.taskState = new TaskState()
		this.controller = controller
		this.mcpHub = mcpHub
		this.updateTaskHistory = updateTaskHistory
		this.postStateToWebview = postStateToWebview
		this.reinitExistingTaskFromId = reinitExistingTaskFromId
		this.cancelTask = cancelTask
		this.apiSlotLimiter = apiSlotLimiter
		this.onFirstApiResponse = params.onFirstApiResponse
		this.skycodeIgnoreController = new SkycodeIgnoreController(cwd)
		this.commandPermissionController = new CommandPermissionController()
		// Determine terminal execution mode and create appropriate terminal manager
		this.terminalExecutionMode = vscodeTerminalExecutionMode || "vscodeTerminal"

		// When backgroundExec mode is selected, use StandaloneTerminalManager for hidden execution
		// Otherwise, use the HostProvider's terminal manager (VSCode terminal)
		if (this.terminalExecutionMode === "backgroundExec") {
			// Import StandaloneTerminalManager for background execution
			this.terminalManager = new StandaloneTerminalManager()
			Logger.info(`[Task ${taskId}] Using StandaloneTerminalManager for backgroundExec mode`)
		} else {
			// Use the host-provided terminal manager (VSCode terminal in VSCode environment)
			this.terminalManager = HostProvider.get().createTerminalManager()
			Logger.info(`[Task ${taskId}] Using HostProvider terminal manager for vscodeTerminal mode`)
		}
		this.terminalManager.setShellIntegrationTimeout(shellIntegrationTimeout)
		this.terminalManager.setTerminalReuseEnabled(terminalReuseEnabled ?? true)
		this.terminalManager.setTerminalOutputLineLimit(terminalOutputLineLimit)
		this.terminalManager.setDefaultTerminalProfile(defaultTerminalProfile)

		this.urlContentFetcher = new UrlContentFetcher(controller.context)
		this.browserSession = new BrowserSession(stateManager)
		this.contextManager = new ContextManager()
		this.streamHandler = new StreamResponseHandler(this.taskState.toolDiagnostics, () => ({ request: this.taskState.apiRequestCount, mistakes: this.taskState.consecutiveMistakeCount }))
		this.cwd = cwd
		this.stateManager = stateManager
		this.workspaceManager = workspaceManager

		// DiffViewProvider opens Diff Editor during edits while FileEditProvider performs
		// edits in the background without stealing user's editor's focus.
		const backgroundEditEnabled = this.stateManager.getGlobalSettingsKey("backgroundEditEnabled")
		this.diffViewProvider = backgroundEditEnabled ? new FileEditProvider() : HostProvider.get().createDiffViewProvider()

		// Subscribe to MCP notifications (per task, by taskId)
		this.mcpHub.addNotificationListener(taskId, async (serverName: string, _level: string, message: string) => {
			// Display notification in chat immediately
			await this.say("mcp_notification", `[${serverName}] ${message}`)
		})

		this.taskId = taskId

		// Initialize taskId first
		if (historyItem) {
			this.ulid = historyItem.ulid ?? ulid()
			this.taskIsFavorited = historyItem.isFavorited
			this.taskState.conversationHistoryDeletedRange = historyItem.conversationHistoryDeletedRange
		} else if (task || images || files) {
			this.ulid = ulid()
		} else {
			throw new Error("Either historyItem or task/images must be provided")
		}

		this.messageStateHandler = new MessageStateHandler({
			cwd,
			taskId: this.taskId,
			ulid: this.ulid,
			taskState: this.taskState,
			taskIsFavorited: this.taskIsFavorited,
			updateTaskHistory: this.updateTaskHistory,
		})

		// Initialize context trackers
		this.fileContextTracker = new FileContextTracker(controller, this.taskId)
		this.modelContextTracker = new ModelContextTracker(this.taskId)
		this.environmentContextTracker = new EnvironmentContextTracker(this.taskId)

		// Initialize focus chain manager only if enabled
		const focusChainSettings = this.stateManager.getGlobalSettingsKey("focusChainSettings")
		if (focusChainSettings.enabled) {
			this.FocusChainManager = new FocusChainManager({
				taskId: this.taskId,
				taskState: this.taskState,
				getMode: () => this.getMode(),
				stateManager: this.stateManager,
				postStateToWebview: this.postStateToWebview,
				say: this.say.bind(this),
				focusChainSettings: focusChainSettings,
			})
		}

		// Build API handler from current settings (also refreshed before each API attempt — see syncApiHandlerFromSettings)
		this.syncApiHandlerFromSettings()

		this.browserSession.setUlid(this.ulid)

		// Note: Task initialization (startTask/resumeTaskFromHistory) is now called
		// from Controller.initTask() AFTER the task instance is fully assigned.
		// This prevents race conditions where hooks run before controller.task is ready.

		// Set up focus chain file watcher (async, runs in background) only if focus chain is enabled
		if (this.FocusChainManager) {
			this.FocusChainManager.setupFocusChainFileWatcher().catch((error) => {
				Logger.error(`[Task ${this.taskId}] Failed to setup focus chain file watcher:`, error)
			})
		}

		// Initialize command executor with config and callbacks
		const commandExecutorConfig: FullCommandExecutorConfig = {
			cwd: this.cwd,
			terminalExecutionMode: this.terminalExecutionMode,
			terminalManager: this.terminalManager,
			taskId: this.taskId,
			ulid: this.ulid,
		}

		const commandExecutorCallbacks: CommandExecutorCallbacks = {
			say: this.say.bind(this) as CommandExecutorCallbacks["say"],
			ask: async (type: string, text?: string, partial?: boolean) => {
				const result = await this.ask(type as SkycodeAsk, text, partial)
				return {
					response: result.response,
					text: result.text,
					images: result.images,
					files: result.files,
				}
			},
			updateBackgroundCommandState: (isRunning: boolean) =>
				this.controller.updateBackgroundCommandState(isRunning, this.taskId),
			updateSkycodeMessage: async (index: number, updates: { commandCompleted?: boolean; text?: string }) => {
				await this.messageStateHandler.updateSkycodeMessage(index, updates)
			},
			getSkycodeMessages: () => this.messageStateHandler.getSkycodeMessages() as Array<{ ask?: string; say?: string }>,
			addToUserMessageContent: (content: { type: string; text: string }) => {
				// Cast to SkycodeTextContentBlock which is compatible with SkycodeContent
				this.taskState.userMessageContent.push({ type: "text", text: content.text } as SkycodeTextContentBlock)
			},
		}

		this.commandExecutor = new CommandExecutor(commandExecutorConfig, commandExecutorCallbacks)

		this.toolExecutor = new ToolExecutor(
			this.controller.context,
			this.taskState,
			this.messageStateHandler,
			this.api,
			this.urlContentFetcher,
			this.browserSession,
			this.diffViewProvider,
			this.mcpHub,
			this.fileContextTracker,
			this.skycodeIgnoreController,
			this.commandPermissionController,
			this.contextManager,
			this.stateManager,
			cwd,
			this.taskId,
			this.ulid,
			this.terminalExecutionMode,
			this.workspaceManager,
			isMultiRootEnabled(this.stateManager),
			this.say.bind(this),
			this.ask.bind(this),
			this.sayAndCreateMissingParamError.bind(this),
			this.removeLastPartialMessageIfExistsWithType.bind(this),
			this.executeCommandTool.bind(this),
			this.checkBackgroundCommand.bind(this),
			this.FocusChainManager?.updateFCListFromToolResponse.bind(this.FocusChainManager) || (async () => {}),
			this.switchToActModeCallback.bind(this),
			this.cancelTask,
			// Atomic hook state helpers for ToolExecutor
			this.setActiveHookExecution.bind(this),
			this.clearActiveHookExecution.bind(this),
			this.getActiveHookExecution.bind(this),
			this.runUserPromptSubmitHook.bind(this),
			() => this.getMode(),
		)
	}

	// Communicate with webview

	// partial has three valid states true (partial message), false (completion of partial message), undefined (individual complete message)
	/**
	 * [SKYCODE] Частичные сообщения идут в вебвью без привязки к задаче и вставляются в видимую ленту,
	 * поэтому от фоновой (неактивной) вкладки их слать нельзя: её сообщения вебвью получит целиком
	 * при переключении (через postState).
	 */
	private async sendPartialIfActive(protoMessage: Parameters<typeof sendPartialMessageEvent>[0]): Promise<void> {
		if (this.controller.activeTask !== this) {
			return
		}
		// [SKYCODE] Поток идёт почти по слову, и каждое обновление несёт весь накопленный текст:
		// сотни тяжёлых сообщений в секунду забивали вебвью — тормозили ввод и переключение вкладок.
		// Промежуточные обновления копим и шлём не чаще PARTIAL_THROTTLE_MS (всегда самое свежее);
		// завершающее (partial=false) уходит сразу и отменяет отложенное.
		protoMessage.sessionId = this._session?.id
		if (!protoMessage.partial) {
			this.pendingPartial = undefined
			await sendPartialMessageEvent(protoMessage)
			return
		}
		this.pendingPartial = protoMessage
		if (this.partialFlushTimer) {
			return
		}
		this.partialFlushTimer = setTimeout(() => {
			this.partialFlushTimer = undefined
			const pending = this.pendingPartial
			this.pendingPartial = undefined
			// Сообщение могли уже завершить — тогда устаревший кусок не шлём
			const current = pending && findLast(this.messageStateHandler.getSkycodeMessages(), (m) => m.ts === pending.ts)
			if (pending && current?.partial && this.controller.activeTask === this) {
				void sendPartialMessageEvent(pending).catch(() => {})
			}
		}, Task.PARTIAL_THROTTLE_MS)
	}

	private static readonly PARTIAL_THROTTLE_MS = 80
	private pendingPartial: Parameters<typeof sendPartialMessageEvent>[0] | undefined
	private partialFlushTimer: ReturnType<typeof setTimeout> | undefined

	async ask(
		type: SkycodeAsk,
		text?: string,
		partial?: boolean,
	): Promise<{
		response: SkycodeAskResponse
		text?: string
		images?: string[]
		files?: string[]
		askTs?: number
	}> {
		// Allow resume asks even when aborted to enable resume button after cancellation
		if (this.taskState.abort && type !== "resume_task" && type !== "resume_completed_task") {
			throw new Error("Skycode instance aborted")
		}
		const providerInfo = this.getCurrentProviderInfo()
		const modelInfo: SkycodeMessageModelInfo = {
			providerId: providerInfo.providerId,
			modelId: providerInfo.model.id,
			mode: providerInfo.mode,
		}
		let askTs: number
		if (partial !== undefined) {
			const skycodeMessages = this.messageStateHandler.getSkycodeMessages()
			const lastMessage = skycodeMessages.at(-1)
			const lastMessageIndex = skycodeMessages.length - 1

			const isUpdatingPreviousPartial =
				lastMessage && lastMessage.partial && lastMessage.type === "ask" && lastMessage.ask === type
			if (partial) {
				if (isUpdatingPreviousPartial) {
					// existing partial message, so update it
					await this.messageStateHandler.updateSkycodeMessage(
						lastMessageIndex,
						{
							text,
							partial,
						},
						{ persist: false },
					)
					// todo be more efficient about saving and posting only new data or one whole message at a time so ignore partial for saves, and only post parts of partial message instead of whole array in new listener
					const protoMessage = convertSkycodeMessageToProto(lastMessage)
					await this.sendPartialIfActive(protoMessage)
					throw new Error("Current ask promise was ignored 1")
				} else {
					// this is a new partial message, so add it with partial state
					// this.askResponse = undefined
					// this.askResponseText = undefined
					// this.askResponseImages = undefined
					askTs = Date.now()
					this.taskState.lastMessageTs = askTs
					await this.messageStateHandler.addToSkycodeMessages({
						ts: askTs,
						type: "ask",
						ask: type,
						text,
						partial,
						modelInfo,
					})
					await this.postStateToWebview()
					throw new Error("Current ask promise was ignored 2")
				}
			} else {
				// partial=false means its a complete version of a previously partial message
				if (isUpdatingPreviousPartial) {
					// this is the complete version of a previously partial message

					/*
					Bug for the history books:
					In the webview we use the ts as the chatrow key for the virtuoso list. Since we would update this ts right at the end of streaming, it would cause the view to flicker. The key prop has to be stable otherwise react has trouble reconciling items between renders, causing unmounting and remounting of components (flickering).
					The lesson here is if you see flickering when rendering lists, it's likely because the key prop is not stable.
					So in this case we must make sure that the message ts is never altered after first setting it.
					*/
					askTs = lastMessage.ts
					this.taskState.lastMessageTs = askTs
					// lastMessage.ts = askTs
					await this.messageStateHandler.updateSkycodeMessage(lastMessageIndex, {
						text,
						partial: false,
					})
					const protoMessage = convertSkycodeMessageToProto(lastMessage)
					await this.sendPartialIfActive(protoMessage)
				} else {
					// this is a new partial=false message, so add it like normal
					askTs = Date.now()
					this.taskState.lastMessageTs = askTs
					await this.messageStateHandler.addToSkycodeMessages({
						ts: askTs,
						type: "ask",
						ask: type,
						text,
						modelInfo,
					})
					await this.postStateToWebview()
				}
			}
		} else {
			// this is a new non-partial message, so add it like normal
			askTs = Date.now()
			this.taskState.lastMessageTs = askTs
			await this.messageStateHandler.addToSkycodeMessages({
				ts: askTs,
				type: "ask",
				ask: type,
				text,
				modelInfo,
			})
			await this.postStateToWebview()
		}

		// --- APPROVAL GATE: Promise-based вместо pWaitFor поллинга ---
		// During task cancellation we reject pending approvals with "Task aborted".
		// Convert this expected cancellation into a normal "no" response to avoid
		// unhandled promise rejection noise in the extension host logs.
		try {
			const result = await this.approvalGate.waitForResponse(askTs, type)
			return result
		} catch (error) {
			if (error instanceof Error && error.message === "Task aborted") {
				return { response: "noButtonClicked" }
			}
			throw error
		}
	}

	async handleWebviewAskResponse(
		askResponse: SkycodeAskResponse,
		text?: string,
		images?: string[],
		files?: string[],
		approvalId?: string,
	) {
		// --- APPROVAL GATE: резолвим pending Promise ---
		// approvalId позволяет маршрутизацию к конкретному pending ask.
		// Если не передан - резолвит последний pending (обратная совместимость).
		const askTs = approvalId ? Number(approvalId) : undefined
		const handled = this.approvalGate.handleResponse(askResponse, text, images, files, askTs)
		if (!handled) {
			if (approvalId) throw new Error("This question has already received a response")
			Logger.warn("[Task] handleWebviewAskResponse: no pending ask found, response dropped")
		}
	}

	async say(
		type: SkycodeSay,
		text?: string,
		images?: string[],
		files?: string[],
		partial?: boolean,
	): Promise<number | undefined> {
		// Allow hook messages even when aborted to enable proper cleanup
		if (this.taskState.abort && type !== "hook_status" && type !== "hook_output_stream") {
			throw new Error("Skycode instance aborted")
		}

		const providerInfo = this.getCurrentProviderInfo()
		const modelInfo: SkycodeMessageModelInfo = {
			providerId: providerInfo.providerId,
			modelId: providerInfo.model.id,
			mode: providerInfo.mode,
		}

		if (partial !== undefined) {
			const lastMessage = this.messageStateHandler.getSkycodeMessages().at(-1)
			const isUpdatingPreviousPartial =
				lastMessage && lastMessage.partial && lastMessage.type === "say" && lastMessage.say === type
			if (partial) {
				if (isUpdatingPreviousPartial) {
					// existing partial message, so update it
					lastMessage.text = text
					lastMessage.images = images
					lastMessage.files = files
					lastMessage.partial = partial
					const protoMessage = convertSkycodeMessageToProto(lastMessage)
					await this.sendPartialIfActive(protoMessage)
					return undefined
				} else {
					// this is a new partial message, so add it with partial state
					const sayTs = Date.now()
					this.taskState.lastMessageTs = sayTs
					await this.messageStateHandler.addToSkycodeMessages({
						ts: sayTs,
						type: "say",
						say: type,
						text,
						images,
						files,
						partial,
						modelInfo,
					})
					await this.postStateToWebview()
					return sayTs
				}
			} else {
				// partial=false means its a complete version of a previously partial message
				if (isUpdatingPreviousPartial) {
					// this is the complete version of a previously partial message, so replace the partial with the complete version
					this.taskState.lastMessageTs = lastMessage.ts
					// lastMessage.ts = sayTs
					lastMessage.text = text
					lastMessage.images = images
					lastMessage.files = files // Ensure files is updated
					lastMessage.partial = false

					// instead of streaming partialMessage events, we do a save and post like normal to persist to disk
					await this.messageStateHandler.saveSkycodeMessagesAndUpdateHistory()
					const protoMessage = convertSkycodeMessageToProto(lastMessage)
					await this.sendPartialIfActive(protoMessage) // more performant than an entire postStateToWebview
					return undefined
				} else {
					// this is a new partial=false message, so add it like normal
					const sayTs = Date.now()
					this.taskState.lastMessageTs = sayTs
					await this.messageStateHandler.addToSkycodeMessages({
						ts: sayTs,
						type: "say",
						say: type,
						text,
						images,
						files,
						modelInfo,
					})
					await this.postStateToWebview()
					return sayTs
				}
			}
		} else {
			// this is a new non-partial message, so add it like normal
			const sayTs = Date.now()
			this.taskState.lastMessageTs = sayTs
			await this.messageStateHandler.addToSkycodeMessages({
				ts: sayTs,
				type: "say",
				say: type,
				text,
				images,
				files,
				modelInfo,
			})
			await this.postStateToWebview()
			return sayTs
		}
	}

	async sayAndCreateMissingParamError(toolName: SkycodeDefaultTool, paramName: string, relPath?: string) {
		const message = t("task.missingParam", { tool: toolName, param: paramName })
		await this.say("error", relPath ? `${message} (${relPath.toPosix()})` : message)
		return formatResponse.toolError(
			formatResponse.missingToolParameterError(paramName, toolName, this.useNativeToolCalls),
		)
	}

	async removeLastPartialMessageIfExistsWithType(type: "ask" | "say", askOrSay: SkycodeAsk | SkycodeSay) {
		const skycodeMessages = this.messageStateHandler.getSkycodeMessages()
		const lastMessage = skycodeMessages.at(-1)
		if (lastMessage?.partial && lastMessage.type === type && (lastMessage.ask === askOrSay || lastMessage.say === askOrSay)) {
			this.messageStateHandler.setSkycodeMessages(skycodeMessages.slice(0, -1))
			await this.messageStateHandler.saveSkycodeMessagesAndUpdateHistory()
		}
	}

	private async discardInterruptedToolPreviews(requestIndex: number): Promise<void> {
		const messages = this.messageStateHandler.getSkycodeMessages()
		const kept = messages.filter((message, index) => index <= requestIndex || !message.partial || !((message.type === "say" && (message.say === "tool" || message.say === "command")) || (message.type === "ask" && (message.ask === "tool" || message.ask === "command"))))
		if (kept.length !== messages.length) {
			await this.messageStateHandler.overwriteSkycodeMessages(kept)
		}
	}

	/**
	 * Check if parallel tool calling is enabled.
	 * Parallel tool calling is enabled if:
	 * 1. User has enabled it in settings, OR
	 * 2. The current model is GPT-5 (which handles parallel tools well)
	 */
	private isParallelToolCallingEnabled(): boolean {
		const modelId = this.api.getModel().id
		return this.stateManager.getGlobalSettingsKey("enableParallelToolCalling") || isGPT5ModelFamily(modelId)
	}

	/** [SKYCODE] Текущий режим этой задачи (не глобальный). */
	public getMode(): Mode {
		return this.mode
	}

	/** [SKYCODE] Меняет режим только этой задачи; глобальный «последний выбранный» пишет контроллер. */
	public setMode(mode: Mode): void {
		this.mode = mode
	}

	private async switchToActModeCallback(): Promise<boolean> {
		return await this.controller.toggleActModeForYoloMode()
	}

	/**
	 * Unified cancellation handler for hook-requested cancellations.
	 * Ensures state is always saved before aborting, regardless of whether
	 * the user clicked cancel or the hook returned {cancel: true}.
	 *
	 * @param hookName The name of the hook for logging
	 * @param wasCancelled Whether user clicked cancel (vs hook returning cancel: true)
	 */
	private async handleHookCancellation(hookName: string, wasCancelled: boolean): Promise<void> {
		// ALWAYS save state, regardless of cancellation source
		this.taskState.didFinishAbortingStream = true

		// Save conversation state to disk
		await this.messageStateHandler.saveSkycodeMessagesAndUpdateHistory()
		await this.messageStateHandler.overwriteApiConversationHistory(this.messageStateHandler.getApiConversationHistory())

		// Update UI
		await this.postStateToWebview()

		// Log for debugging
		Logger.log(`[Task ${this.taskId}] ${hookName} hook cancelled (userInitiated: ${wasCancelled})`)
	}

	/**
	 * Calculate the new deleted range for PreCompact hook
	 * @param apiConversationHistory The full API conversation history
	 * @returns Tuple with start and end indices for the deleted range
	 */
	private calculatePreCompactDeletedRange(apiConversationHistory: SkycodeStorageMessage[]): [number, number] {
		const newDeletedRange = this.contextManager.getNextTruncationRange(
			apiConversationHistory,
			this.taskState.conversationHistoryDeletedRange,
			"quarter", // Force aggressive truncation on error
		)

		return newDeletedRange || [0, 0]
	}

	private async runUserPromptSubmitHook(
		userContent: SkycodeContent[],
		_context: "initial_task" | "resume" | "feedback",
	): Promise<{ cancel?: boolean; wasCancelled?: boolean; contextModification?: string; errorMessage?: string }> {
		const hooksEnabled = getHooksEnabledSafe()

		if (!hooksEnabled) {
			return {}
		}

		const { extractUserPromptFromContent } = await import("./utils/extractUserPromptFromContent")

		// Extract clean user prompt from content, stripping system wrappers and metadata
		const promptText = extractUserPromptFromContent(userContent)

		const userPromptResult = await executeHook({
			hookName: "UserPromptSubmit",
			hookInput: {
				userPromptSubmit: {
					prompt: promptText,
					attachments: [],
				},
			},
			isCancellable: true,
			say: this.say.bind(this),
			setActiveHookExecution: this.setActiveHookExecution.bind(this),
			clearActiveHookExecution: this.clearActiveHookExecution.bind(this),
			messageStateHandler: this.messageStateHandler,
			taskId: this.taskId,
			hooksEnabled,
		})

		// Handle cancellation from hook
		if (userPromptResult.cancel === true && userPromptResult.wasCancelled) {
			// Set flag to allow Controller.cancelTask() to proceed
			this.taskState.didFinishAbortingStream = true
			// Save BOTH files so Controller.cancelTask() can find the task
			await this.messageStateHandler.saveSkycodeMessagesAndUpdateHistory()
			await this.messageStateHandler.overwriteApiConversationHistory(this.messageStateHandler.getApiConversationHistory())
			await this.postStateToWebview()
		}

		return {
			cancel: userPromptResult.cancel,
			contextModification: userPromptResult.contextModification,
			errorMessage: userPromptResult.errorMessage,
		}
	}

	// Task lifecycle

	public async startTask(task?: string, images?: string[], files?: string[]): Promise<void> {
		try {
			await this.skycodeIgnoreController.initialize()
		} catch (error) {
			Logger.error("Failed to initialize SkycodeIgnoreController:", error)
			// Optionally, inform the user or handle the error appropriately
		}
		// [SKYCODE] Каждая задача — ещё одна «сессия» для пробных записей памяти (см. core/memory)
		if (this.stateManager.getGlobalSettingsKey("memoryEnabled")) {
			void MemoryStore.get().noteTaskStarted(this.taskId, this.cwd)
		}
		// conversationHistory (for API) and skycodeMessages (for webview) need to be in sync
		// if the extension process were killed, then on restart the skycodeMessages might not be empty, so we need to set it to [] when we create a new Skycode client (otherwise webview would show stale messages from previous session)
		this.messageStateHandler.setSkycodeMessages([])
		this.messageStateHandler.setApiConversationHistory([])

		await this.postStateToWebview()

		const messageTs = await this.say("text", task, images, files)

		// Start checkpoint linked to this message for Retry/Delete functionality
		if (messageTs) {
			try {
				const diffSystem = getDiffSystem()
				await diffSystem.startCheckpoint(`Task: ${task?.substring(0, 50)}...`, messageTs, this.taskId)
			} catch (error) {
				Logger.error("Failed to start checkpoint:", error)
			}
		}

		this.taskState.isInitialized = true

		const imageBlocks: SkycodeImageContentBlock[] = formatResponse.imageBlocks(images)

		const userContent: SkycodeUserContent[] = [
			{
				type: "text",
				text: `<task>\n${task}\n</task>`,
			},
			...imageBlocks,
		]

		if (files && files.length > 0) {
			const fileContentString = await processFilesIntoText(files)
			if (fileContentString) {
				userContent.push({
					type: "text",
					text: fileContentString,
				})
			}
		}

		// Add TaskStart hook context to the conversation if provided
		const hooksEnabled = getHooksEnabledSafe()
		if (hooksEnabled) {
			const taskStartResult = await executeHook({
				hookName: "TaskStart",
				hookInput: {
					taskStart: {
						taskMetadata: {
							taskId: this.taskId,
							ulid: this.ulid,
							initialTask: task || "",
						},
					},
				},
				isCancellable: true,
				say: this.say.bind(this),
				setActiveHookExecution: this.setActiveHookExecution.bind(this),
				clearActiveHookExecution: this.clearActiveHookExecution.bind(this),
				messageStateHandler: this.messageStateHandler,
				taskId: this.taskId,
				hooksEnabled,
			})

			// Handle cancellation from hook
			if (taskStartResult.cancel === true) {
				// Always save state regardless of cancellation source
				await this.handleHookCancellation("TaskStart", taskStartResult.wasCancelled)

				// Let Controller handle the cancellation (it will call abortTask)
				await this.cancelTask()
				return
			}

			// Add context modification to the conversation if provided
			if (taskStartResult.contextModification) {
				const contextText = taskStartResult.contextModification.trim()
				if (contextText) {
					userContent.push({
						type: "text",
						text: `<hook_context source="TaskStart">\n${contextText}\n</hook_context>`,
					})
				}
			}
		}

		// Defensive check: Verify task wasn't aborted during hook execution before continuing
		// Must be OUTSIDE the hooksEnabled block to prevent UserPromptSubmit from running
		if (this.taskState.abort) {
			return
		}

		// Run UserPromptSubmit hook for initial task (after TaskStart for UI ordering)
		const userPromptHookResult = await this.runUserPromptSubmitHook(userContent, "initial_task")

		// Defensive check: Verify task wasn't aborted during hook execution (handles async cancellation)
		if (this.taskState.abort) {
			return
		}

		// Handle hook cancellation
		if (userPromptHookResult.cancel === true) {
			await this.handleHookCancellation("UserPromptSubmit", userPromptHookResult.wasCancelled ?? false)
			await this.cancelTask()
			return
		}

		// Add hook context if provided
		if (userPromptHookResult.contextModification) {
			userContent.push({
				type: "text",
				text: `<hook_context source="UserPromptSubmit">\n${userPromptHookResult.contextModification}\n</hook_context>`,
			})
		}

		// Record environment metadata for new task
		try {
			await this.environmentContextTracker.recordEnvironment()
		} catch (error) {
			Logger.error("Failed to record environment metadata:", error)
		}

		// Multi-step workflow: detect .yaml workflow and run orchestrator instead of plain loop
		const workflowDefinition = await this.detectMultiStepWorkflow(task)
		if (workflowDefinition) {
			const { WorkflowOrchestrator } = await import("@core/workflow")
			// [SKYCODE] Сама команда «/имя» модели не нужна — передаём только то, что пользователь дописал к ней
			const { SLASH_COMMAND_IN_TEXT } = await import("@core/workflow/resolveCommand")
			const userInput = (task || "").replace(SLASH_COMMAND_IN_TEXT, " ").trim()
			const orchestrator = new WorkflowOrchestrator(this.asWorkflowCapable(), workflowDefinition, userInput, "")
			this._session?.pipeline.start()
			await orchestrator.execute()
			this._session?.pipeline.complete()
			return
		}

		await this.initiateTaskLoop(userContent)
	}

	public async resumeTaskFromHistory() {
		try {
			await this.skycodeIgnoreController.initialize()
		} catch (error) {
			Logger.error("Failed to initialize SkycodeIgnoreController:", error)
			// Optionally, inform the user or handle the error appropriately
		}
		// [SKYCODE] Каждая задача — ещё одна «сессия» для пробных записей памяти (см. core/memory)
		if (this.stateManager.getGlobalSettingsKey("memoryEnabled")) {
			void MemoryStore.get().noteTaskStarted(this.taskId, this.cwd)
		}

		const savedSkycodeMessages = await getSavedSkycodeMessages(this.taskId)

		// Remove any resume messages that may have been added before

		const lastRelevantMessageIndex = findLastIndex(
			savedSkycodeMessages,
			(m) => !(m.ask === "resume_task" || m.ask === "resume_completed_task"),
		)
		if (lastRelevantMessageIndex !== -1) {
			savedSkycodeMessages.splice(lastRelevantMessageIndex + 1)
		}

		// since we don't use api_req_finished anymore, we need to check if the last api_req_started has a cost value, if it doesn't and no cancellation reason to present, then we remove it since it indicates an api request without any partial content streamed
		const lastApiReqStartedIndex = findLastIndex(savedSkycodeMessages, (m) => m.type === "say" && m.say === "api_req_started")
		if (lastApiReqStartedIndex !== -1) {
			const lastApiReqStarted = savedSkycodeMessages[lastApiReqStartedIndex]
			const { cost, cancelReason }: SkycodeApiReqInfo = JSON.parse(lastApiReqStarted.text || "{}")
			if (cost === undefined && cancelReason === undefined) {
				savedSkycodeMessages.splice(lastApiReqStartedIndex, 1)
			}
		}

		// [SKYCODE] Частичные сообщения от оборванного потока (например «Думает» после закрытия вкладки)
		// дописать уже некому: пустые выбрасываем, остальные считаем завершёнными. Иначе после
		// восстановления в ленте вечно крутился спиннер «Думает» с пустым содержимым.
		for (let i = savedSkycodeMessages.length - 1; i >= 0; i--) {
			const message = savedSkycodeMessages[i]
			if (!message.partial) {
				continue
			}
			if (!message.text?.trim() && !message.reasoning?.trim()) {
				savedSkycodeMessages.splice(i, 1)
			} else {
				message.partial = false
			}
		}

		await this.messageStateHandler.overwriteSkycodeMessages(savedSkycodeMessages)
		this.messageStateHandler.setSkycodeMessages(await getSavedSkycodeMessages(this.taskId))

		// Now present the skycode messages to the user and ask if they want to resume (NOTE: we ran into a bug before where the apiconversationhistory wouldn't be initialized when opening a old task, and it was because we were waiting for resume)
		// This is important in case the user deletes messages without resuming the task first
		const savedApiConversationHistory = await getSavedApiConversationHistory(this.taskId)

		this.messageStateHandler.setApiConversationHistory(savedApiConversationHistory)

		// load the context history state
		await ensureTaskDirectoryExists(this.taskId)
		await this.contextManager.initializeContextHistory(await ensureTaskDirectoryExists(this.taskId))

		const lastSkycodeMessage = this.messageStateHandler
			.getSkycodeMessages()
			.slice()
			.reverse()
			.find((m) => !(m.ask === "resume_task" || m.ask === "resume_completed_task")) // could be multiple resume tasks

		let askType: SkycodeAsk
		if (lastSkycodeMessage?.ask === "completion_result") {
			askType = "resume_completed_task"
		} else {
			askType = "resume_task"
		}

		this.taskState.isInitialized = true
		this.taskState.abort = false // Reset abort flag when resuming task

		const { response, text, images, files } = await this.ask(askType) // calls poststatetowebview

		// Initialize newUserContent array for hook context
		const newUserContent: SkycodeContent[] = []

		// Run TaskResume hook AFTER user clicks resume button
		const hooksEnabled = getHooksEnabledSafe()
		if (hooksEnabled) {
			const skycodeMessages = this.messageStateHandler.getSkycodeMessages()
			const taskResumeResult = await executeHook({
				hookName: "TaskResume",
				hookInput: {
					taskResume: {
						taskMetadata: {
							taskId: this.taskId,
							ulid: this.ulid,
						},
						previousState: {
							lastMessageTs: lastSkycodeMessage?.ts?.toString() || "",
							messageCount: skycodeMessages.length.toString(),
							conversationHistoryDeleted: (this.taskState.conversationHistoryDeletedRange !== undefined).toString(),
						},
					},
				},
				isCancellable: true,
				say: this.say.bind(this),
				setActiveHookExecution: this.setActiveHookExecution.bind(this),
				clearActiveHookExecution: this.clearActiveHookExecution.bind(this),
				messageStateHandler: this.messageStateHandler,
				taskId: this.taskId,
				hooksEnabled,
			})

			// Handle cancellation from hook
			if (taskResumeResult.cancel === true) {
				// UNIFIED: Always save state regardless of cancellation source
				await this.handleHookCancellation("TaskResume", taskResumeResult.wasCancelled)

				// Let Controller handle the cancellation (it will call abortTask)
				await this.cancelTask()
				return
			}

			// Add context if provided
			if (taskResumeResult.contextModification) {
				newUserContent.push({
					type: "text",
					text: `<hook_context source="TaskResume" type="general">\n${taskResumeResult.contextModification}\n</hook_context>`,
				})
			}
		}

		// Defensive check: Verify task wasn't aborted during hook execution before continuing
		// Must be OUTSIDE the hooksEnabled block to prevent UserPromptSubmit from running
		if (this.taskState.abort) {
			return
		}

		let responseText: string | undefined
		let responseImages: string[] | undefined
		let responseFiles: string[] | undefined
		if (response === "messageResponse" || text || (images && images.length > 0) || (files && files.length > 0)) {
			const feedbackTs = await this.say("user_feedback", text, images, files)

			// Start a NEW checkpoint for this follow-up message.
			// This allows per-message rollback: deleting this message
			// only reverts changes made after it, not the entire task.
			Logger.log(`[Task] Feedback message sent, feedbackTs=${feedbackTs}, will start checkpoint`)
			if (feedbackTs) {
				try {
					const diffSystem = getDiffSystem()
					await diffSystem.startCheckpoint(`Feedback: ${text?.substring(0, 50)}...`, feedbackTs, this.taskId)
					Logger.log(`[Task] Checkpoint started for feedback ts=${feedbackTs}`)
				} catch (error) {
					Logger.error("Failed to start checkpoint for feedback:", error)
				}
			} else {
				Logger.warn(`[Task] feedbackTs is undefined, no checkpoint created`)
			}

			responseText = text
			responseImages = images
			responseFiles = files
		}

		// need to make sure that the api conversation history can be resumed by the api, even if it goes out of sync with skycode messages

		// Use the already-loaded API conversation history from memory instead of reloading from disk
		// This prevents issues where the file might be empty or stale after hook execution
		const existingApiConversationHistory = this.messageStateHandler.getApiConversationHistory()

		// Remove the last user message so we can update it with the resume message
		let modifiedOldUserContent: SkycodeContent[] // either the last message if its user message, or the user message before the last (assistant) message
		let modifiedApiConversationHistory: SkycodeStorageMessage[] // need to remove the last user message to replace with new modified user message
		if (existingApiConversationHistory.length > 0) {
			const lastMessage = existingApiConversationHistory[existingApiConversationHistory.length - 1]
			if (lastMessage.role === "assistant") {
				modifiedApiConversationHistory = [...existingApiConversationHistory]
				modifiedOldUserContent = []
			} else if (lastMessage.role === "user") {
				const existingUserContent: SkycodeContent[] = Array.isArray(lastMessage.content)
					? lastMessage.content
					: [{ type: "text", text: lastMessage.content }]
				modifiedApiConversationHistory = existingApiConversationHistory.slice(0, -1)
				modifiedOldUserContent = [...existingUserContent]
			} else {
				throw new Error("Unexpected: Last message is not a user or assistant message")
			}
		} else {
			// No API conversation history yet (e.g., cancelled during hook before first API request)
			// Start fresh with empty history and no previous content
			modifiedApiConversationHistory = []
			modifiedOldUserContent = []
		}

		// Add previous content to newUserContent array
		newUserContent.push(...modifiedOldUserContent)

		const agoText = (() => {
			const timestamp = lastSkycodeMessage?.ts ?? Date.now()
			const now = Date.now()
			const diff = now - timestamp
			const minutes = Math.floor(diff / 60000)
			const hours = Math.floor(minutes / 60)
			const days = Math.floor(hours / 24)

			if (days > 0) {
				return `${days} day${days > 1 ? "s" : ""} ago`
			}
			if (hours > 0) {
				return `${hours} hour${hours > 1 ? "s" : ""} ago`
			}
			if (minutes > 0) {
				return `${minutes} minute${minutes > 1 ? "s" : ""} ago`
			}
			return "just now"
		})()

		const wasRecent = lastSkycodeMessage?.ts && Date.now() - lastSkycodeMessage.ts < 30_000

		// Check if there are pending file context warnings before calling taskResumption
		const pendingContextWarning = await this.fileContextTracker.retrieveAndClearPendingFileContextWarning()
		const hasPendingFileContextWarnings = pendingContextWarning && pendingContextWarning.length > 0

		const mode = this.getMode()
		const [taskResumptionMessage, userResponseMessage] = formatResponse.taskResumption(
			isReadOnlyMode(mode) ? "plan" : "act",
			agoText,
			this.cwd,
			wasRecent,
			responseText,
			hasPendingFileContextWarnings,
		)

		if (taskResumptionMessage !== "") {
			newUserContent.push({
				type: "text",
				text: taskResumptionMessage,
			})
		}

		if (userResponseMessage !== "") {
			newUserContent.push({
				type: "text",
				text: userResponseMessage,
			})
		}

		if (responseImages && responseImages.length > 0) {
			newUserContent.push(...formatResponse.imageBlocks(responseImages))
		}

		if (responseFiles && responseFiles.length > 0) {
			const fileContentString = await processFilesIntoText(responseFiles)
			if (fileContentString) {
				newUserContent.push({
					type: "text",
					text: fileContentString,
				})
			}
		}

		// Inject file context warning if there were pending warnings from message editing
		if (pendingContextWarning && pendingContextWarning.length > 0) {
			const fileContextWarning = formatResponse.fileContextWarning(pendingContextWarning)
			newUserContent.push({
				type: "text",
				text: fileContextWarning,
			})
		}

		// Run UserPromptSubmit hook for task resumption with ONLY the new user feedback
		// (not the entire conversation context that includes previous messages)
		const userFeedbackContent = await buildUserFeedbackContent(responseText, responseImages, responseFiles)

		const userPromptHookResult = await this.runUserPromptSubmitHook(userFeedbackContent, "resume")

		// Defensive check: Verify task wasn't aborted during hook execution (handles async cancellation)
		if (this.taskState.abort) {
			return
		}

		// Handle hook cancellation request
		if (userPromptHookResult.cancel === true) {
			// The hook already updated its status to "cancelled" internally and saved state
			await this.cancelTask()
			return
		}

		// Add hook context if provided (after all other content)
		if (userPromptHookResult.contextModification) {
			newUserContent.push({
				type: "text",
				text: `<hook_context source="UserPromptSubmit">\n${userPromptHookResult.contextModification}\n</hook_context>`,
			})
		}

		// Record environment metadata when resuming task (tracks cross-platform migrations)
		try {
			await this.environmentContextTracker.recordEnvironment()
		} catch (error) {
			Logger.error("Failed to record environment metadata on resume:", error)
		}

		await this.messageStateHandler.overwriteApiConversationHistory(modifiedApiConversationHistory)
		await this.initiateTaskLoop(newUserContent)
	}

	private async initiateTaskLoop(userContent: SkycodeContent[]): Promise<void> {
		// Pipeline: начинаем run
		this._session?.pipeline.start()

		// Reset session budget counters for the new user turn
		this.taskState.turnToolCallCount = 0
		this.taskState.recentToolCallSignatures = []
		this.taskState.consecutiveReadOnlyToolCalls = 0
		this.taskState.sessionBudgetExhausted = false

		let nextUserContent = userContent
		let includeFileDetails = true
		while (!this.taskState.abort) {
			// Pipeline: новая итерация
			this._session?.pipeline.nextIteration()

			const didEndLoop = await this.recursivelyMakeSkycodeRequests(nextUserContent, includeFileDetails)
			includeFileDetails = false // we only need file details the first time

			//  The way this agentic loop works is that skycode will be given a task that he then calls tools to complete. unless there's an attempt_completion call, we keep responding back to him with his tool's responses until he either attempt_completion or does not use anymore tools. If he does not use anymore tools, we ask him to consider if he's completed the task and then call attempt_completion, otherwise proceed with completing the task.

			if (didEndLoop) {
				// For now a task never 'completes'. This will only happen if the user hits max requests and denies resetting the count.
				this._session?.pipeline.complete()
				break
			} else {
				// this.say(
				// 	"tool",
				// 	"Skycode responded with only text blocks but has not called attempt_completion yet. Forcing him to continue with task..."
				// )
				nextUserContent = [
					{
						type: "text",
						text: formatResponse.noToolsUsed(this.useNativeToolCalls),
					},
				]
				this.taskState.consecutiveMistakeCount++
			}
		}
	}

	/**
	 * Run agent loop for a single workflow step.
	 * Similar to initiateTaskLoop but exits on stepCompleted flag (set by attempt_completion).
	 * Does not manage pipeline start/complete — the orchestrator handles that.
	 */
	public async initiateStepLoop(userContent: SkycodeUserContent[]): Promise<void> {
		this.taskState.stepCompleted = false
		this.taskState.isWorkflowStep = true

		const nextUserContent: SkycodeContent[] = userContent
		while (!this.taskState.abort && !this.taskState.stepCompleted) {
			this._session?.pipeline.nextIteration()

			const didEndLoop = await this.recursivelyMakeSkycodeRequests(nextUserContent, false)

			if (didEndLoop || this.taskState.stepCompleted) {
				break
			}

			// Workflow step: if agent responded with text only (no tools, no attempt_completion),
			// treat the step as complete. Don't loop — prevents infinite text-only cycles.
			break
		}

		this.taskState.isWorkflowStep = false
	}

	/**
	 * Detect if the task text contains a slash command that references a multi-step .yaml workflow.
	 */
	private async detectMultiStepWorkflow(task?: string): Promise<import("@core/workflow").WorkflowDefinition | null> {
		if (!task) {
			return null
		}

		// [SKYCODE] Тот же поиск, что и в чате (core/workflow/resolveCommand): имя с расширением или без
		const { SLASH_COMMAND_IN_TEXT, resolveScenario } = await import("@core/workflow/resolveCommand")
		const slashMatch = task.match(SLASH_COMMAND_IN_TEXT)
		if (!slashMatch) {
			return null
		}

		const stateManager = StateManager.get()
		const scenario = resolveScenario(
			slashMatch[2],
			stateManager.getWorkspaceStateKey("workflowToggles") || {},
			stateManager.getGlobalSettingsKey("globalWorkflowToggles") || {},
		)
		if (!scenario?.multiStep) {
			return null
		}

		const { parseWorkflowFile } = await import("@core/workflow")
		try {
			return await parseWorkflowFile(scenario.fullPath)
		} catch (error) {
			Logger.error(`Failed to parse multi-step workflow ${scenario.fullPath}:`, error)
			return null
		}
	}

	/**
	 * Adapter to expose Task as WorkflowCapableTask for the orchestrator.
	 */
	private asWorkflowCapable(): import("@core/workflow").WorkflowCapableTask {
		return {
			getUlid: () => this.ulid,
			isAborted: () => this.taskState.abort,
			initiateStepLoop: (userContent) => this.initiateStepLoop(userContent as SkycodeUserContent[]),
			sayTaskProgress: (text) => this.sayTaskProgress(text),
			sayWorkflowStepStart: async (data) => {
				await this.say("workflow_step_start", JSON.stringify(data))
			},
			setSilentStep: (silent) => {
				this.taskState.isSilentStep = silent
			},
		}
	}

	private async sayTaskProgress(text: string): Promise<void> {
		await this.say("task_progress", text)
		this.taskState.currentFocusChainChecklist = text
		await this.postStateToWebview()
	}

	/**
	 * Determines if the TaskCancel hook should run.
	 * Only runs if there's actual active work happening or if work was started in this session.
	 * Does NOT run when just showing the resume button or completion button with no active work.
	 * @returns true if the hook should run, false otherwise
	 */
	private async shouldRunTaskCancelHook(): Promise<boolean> {
		// Atomically check for active hook execution (work happening now)
		const activeHook = await this.getActiveHookExecution()
		if (activeHook) {
			return true
		}

		// Run if the API is currently streaming (work happening now)
		if (this.taskState.isStreaming) {
			return true
		}

		// Run if we're waiting for the first chunk (work happening now)
		if (this.taskState.isWaitingForFirstChunk) {
			return true
		}

		// Run if there's active background command (work happening now)
		if (this.commandExecutor.hasActiveBackgroundCommand()) {
			return true
		}

		// Check if we're at a button-only state (no active work, just waiting for user action)
		const skycodeMessages = this.messageStateHandler.getSkycodeMessages()
		const lastMessage = skycodeMessages.at(-1)
		const isAtButtonOnlyState =
			lastMessage?.type === "ask" &&
			(lastMessage.ask === "resume_task" ||
				lastMessage.ask === "resume_completed_task" ||
				lastMessage.ask === "completion_result")

		if (isAtButtonOnlyState) {
			// At button-only state - DON'T run hook because we're just waiting for user input
			// These button states appear when:
			// 1. Opening from history (resume_task/resume_completed_task)
			// 2. After task completion (completion_result with "Start New Task" button)
			// 3. After cancelling during active work (but work already stopped)
			// In all cases, we shouldn't run TaskCancel hook
			return false
		}

		// Not at a button-only state - we're in the middle of work or just finished something
		// Run the hook since cancelling would interrupt actual work
		return true
	}

	async abortTask() {
		try {
			// PHASE 0: Immediately kill the LLM stream so the for-await loop exits ASAP.
			// This is the single biggest source of cancel latency — the HTTP stream
			// stays open until the next chunk arrives (can be seconds on slow models).
			this.api.abort?.()

			// [SKYCODE] Сбрасываем отложенный сброс частичного сообщения и отложенную подмену api-обработчика
			if (this.partialFlushTimer) {
				clearTimeout(this.partialFlushTimer)
				this.partialFlushTimer = undefined
			}
			this.pendingPartial = undefined
			this.pendingApi = undefined

			// [SKYCODE] Выходим из очереди на слот и освобождаем занятый (идемпотентно)
			this.abortController.abort()
			this.apiSlotRelease?.()

			// PHASE 1: Check if TaskCancel should run BEFORE any cleanup
			// We must capture this state now because subsequent cleanup will
			// clear the active work indicators that shouldRunTaskCancelHook checks
			const shouldRunTaskCancelHook = await this.shouldRunTaskCancelHook()

			// PHASE 1.5: Reject all pending approval promises
			this.approvalGate.rejectAll("Task aborted")

			// PHASE 2: Set abort flag to prevent race conditions
			// This must happen before canceling hooks so that hook catch blocks
			// can properly detect the abort state
			this.taskState.abort = true

			// PHASE 3: Cancel any running hook execution
			const activeHook = await this.getActiveHookExecution()
			if (activeHook) {
				try {
					await this.cancelHookExecution()
					// Clear activeHookExecution after hook is signaled
					await this.clearActiveHookExecution()
				} catch (error) {
					Logger.error("Failed to cancel hook during task abort", error)
					// Still clear state even on error to prevent stuck state
					await this.clearActiveHookExecution()
				}
			}

			if (this.commandExecutor.hasActiveBackgroundCommand()) {
				try {
					await this.commandExecutor.cancelBackgroundCommand()
				} catch (error) {
					Logger.error("Failed to cancel background command during task abort", error)
				}
			}

			// PHASE 4: Run TaskCancel hook
			// This allows the hook UI to appear in the webview
			// Use the shouldRunTaskCancelHook value we captured in Phase 1
			const hooksEnabled = getHooksEnabledSafe()
			if (hooksEnabled && shouldRunTaskCancelHook) {
				try {
					await executeHook({
						hookName: "TaskCancel",
						hookInput: {
							taskCancel: {
								taskMetadata: {
									taskId: this.taskId,
									ulid: this.ulid,
									completionStatus: this.taskState.abandoned ? "abandoned" : "cancelled",
								},
							},
						},
						isCancellable: false, // TaskCancel is NOT cancellable
						say: this.say.bind(this),
						// No setActiveHookExecution or clearActiveHookExecution for non-cancellable hooks
						messageStateHandler: this.messageStateHandler,
						taskId: this.taskId,
						hooksEnabled,
					})

					// TaskCancel completed successfully
					// Present resume button after successful TaskCancel hook
					const lastSkycodeMessage = this.messageStateHandler
						.getSkycodeMessages()
						.slice()
						.reverse()
						.find((m) => !(m.ask === "resume_task" || m.ask === "resume_completed_task"))

					let askType: SkycodeAsk
					if (lastSkycodeMessage?.ask === "completion_result") {
						askType = "resume_completed_task"
					} else {
						askType = "resume_task"
					}

					// Present the resume ask - this will show the resume button in the UI
					// We don't await this because we want to set the abort flag immediately
					// The ask will be waiting when the user decides to resume
					this.ask(askType).catch((error) => {
						// If ask fails (e.g., task was cleared), that's okay - just log it
						Logger.log("[TaskCancel] Resume ask failed (task may have been cleared):", error)
					})
				} catch (error) {
					// TaskCancel hook failed - non-fatal, just log
					Logger.error("[TaskCancel Hook] Failed (non-fatal):", error)
				}
			}

			// PHASE 5: Immediately update UI to reflect abort state
			try {
				await this.messageStateHandler.saveSkycodeMessagesAndUpdateHistory()
				await this.postStateToWebview()
			} catch (error) {
				Logger.error("Failed to post state after setting abort flag", error)
			}

			// PHASE 6: Clean up resources
			this.terminalManager.disposeAll()
			this.urlContentFetcher.closeBrowser()
			await this.browserSession.dispose()
			this.skycodeIgnoreController.dispose()
			this.fileContextTracker.dispose()
			// need to await for when we want to make sure directories/files are reverted before
			// re-starting the task from a checkpoint
			await this.diffViewProvider.revertChanges()
			// Unsubscribe from MCP notifications when task is aborted
			this.mcpHub.removeNotificationListener(this.taskId)
			if (this.FocusChainManager) {
				this.FocusChainManager.dispose()
			}
		} finally {
			// Final state update to notify UI that abort is complete
			try {
				await this.postStateToWebview()
			} catch (error) {
				Logger.error("Failed to post final state after abort", error)
			}
		}
	}

	// Tools
	async executeCommandTool(
		command: string,
		timeoutSeconds: number | undefined,
	): Promise<[boolean, SkycodeToolResponseContent]> {
		return this.commandExecutor.execute(command, timeoutSeconds)
	}

	/**
	 * Check the status of a background command (or all background commands if no id provided).
	 * Returns a formatted string with the command status and output.
	 */
	async checkBackgroundCommand(id?: string): Promise<string> {
		return this.commandExecutor.checkBackgroundCommand(id)
	}

	/**
	 * Cancel a background command that is running in the background
	 * @returns true if a command was cancelled, false if no command was running
	 */
	public async cancelBackgroundCommand(): Promise<boolean> {
		return this.commandExecutor.cancelBackgroundCommand()
	}

	/**
	 * Cancel a currently running hook execution
	 * @returns true if a hook was cancelled, false if no hook was running
	 */
	public async cancelHookExecution(): Promise<boolean> {
		const activeHook = await this.getActiveHookExecution()
		if (!activeHook) {
			return false
		}

		const { hookName, toolName, messageTs, abortController } = activeHook

		try {
			// Abort the hook process
			abortController.abort()

			// Update hook message status to "cancelled"
			const skycodeMessages = this.messageStateHandler.getSkycodeMessages()
			const hookMessageIndex = skycodeMessages.findIndex((m) => m.ts === messageTs)
			if (hookMessageIndex !== -1) {
				const cancelledMetadata = {
					hookName,
					toolName,
					status: "cancelled",
					exitCode: 130, // Standard SIGTERM exit code
				}
				await this.messageStateHandler.updateSkycodeMessage(hookMessageIndex, {
					text: JSON.stringify(cancelledMetadata),
				})
			}

			// Notify UI that hook was cancelled
			await this.say("hook_output_stream", "\nHook execution cancelled by user")

			// Return success - let caller (abortTask) handle next steps
			// DON'T call abortTask() here to avoid infinite recursion
			return true
		} catch (error) {
			Logger.error("Failed to cancel hook execution", error)
			return false
		}
	}

	/**
	 * Rebuild {@link api} from the latest StateManager settings. The handler was historically created only in
	 * the constructor, which made the active model/provider lag behind the settings UI until a new task.
	 */
	private syncApiHandlerFromSettings(): void {
		const apiConfiguration = this.stateManager.getApiConfiguration()
		const effectiveApiConfiguration: ApiConfiguration = {
			...apiConfiguration,
			ulid: this.ulid,
			onRetryAttempt: async (attempt: number, maxRetries: number, delay: number, error: any) => {
				// [SKYCODE] Давление от провайдера — лимитеру до ожидания UI
				if (!this.abortController.signal.aborted) {
					this.apiSlotLimiter?.reportPressure(error)
				}
				const skycodeMessages = this.messageStateHandler.getSkycodeMessages()
				const lastApiReqStartedIndex = findLastIndex(skycodeMessages, (m) => m.say === "api_req_started")
				if (lastApiReqStartedIndex !== -1) {
					try {
						const currentApiReqInfo: SkycodeApiReqInfo = JSON.parse(
							skycodeMessages[lastApiReqStartedIndex].text || "{}",
						)
						currentApiReqInfo.retryStatus = {
							attempt: attempt, // attempt is already 1-indexed from retry.ts
							maxAttempts: maxRetries, // total attempts
							delaySec: Math.round(delay / 1000),
							errorSnippet: error?.message ? `${String(error.message).substring(0, 50)}...` : undefined,
						}
						delete currentApiReqInfo.cancelReason
						delete currentApiReqInfo.streamingFailedMessage
						await this.messageStateHandler.updateSkycodeMessage(lastApiReqStartedIndex, {
							text: JSON.stringify(currentApiReqInfo),
						})

						await this.postStateToWebview().catch((e) =>
							Logger.error("Error posting state to webview in onRetryAttempt:", e),
						)
					} catch (e) {
						Logger.error(`[Task ${this.taskId}] Error updating api_req_started with retryStatus:`, e)
					}
				}
			},
		}
		const mode = this.getMode()
		const apiMode = getApiSettingsMode(mode)
		const currentProvider = apiMode === "plan" ? apiConfiguration.planModeApiProvider : apiConfiguration.actModeApiProvider

		const openaiReasoningEffort = this.stateManager.getGlobalSettingsKey("openaiReasoningEffort")
		if (currentProvider === "openai" || currentProvider === "openai-native") {
			if (apiMode === "plan") {
				effectiveApiConfiguration.planModeReasoningEffort = openaiReasoningEffort
			} else {
				effectiveApiConfiguration.actModeReasoningEffort = openaiReasoningEffort
			}
		}

		this.pendingApi = undefined // новый обработчик и так собран по актуальным настройкам
		this.api = buildApiHandler(effectiveApiConfiguration, mode)
	}

	/**
	 * [SKYCODE] Подмена api-обработчика при смене режима/ключа снаружи (контроллер). Пока идёт запрос к модели,
	 * подмена откладывается до его конца: иначе abort() попадал в новый обработчик (старый HTTP-поток жил дальше),
	 * а стоимость/модель запроса считались по чужому обработчику.
	 */
	replaceApiHandler(handler: ApiHandler): void {
		if (this.taskState.isStreaming || this.taskState.isWaitingForFirstChunk || this.taskState.isWaitingForApiSlot) {
			this.pendingApi = handler
			return
		}
		this.api = handler
	}

	private pendingApi: ApiHandler | undefined

	private getCurrentProviderInfo(): ApiProviderInfo {
		const model = this.api.getModel()
		const apiConfig = this.stateManager.getApiConfiguration()
		const mode = this.getMode()
		const providerId = (
			getApiSettingsMode(mode) === "plan" ? apiConfig.planModeApiProvider : apiConfig.actModeApiProvider
		) as string
		const customPrompt = this.stateManager.getGlobalSettingsKey("customPrompt")
		return { model, providerId, customPrompt, mode }
	}

	private getApiRequestIdSafe(): string | undefined {
		const apiLike = this.api as Partial<{
			getLastRequestId: () => string | undefined
			lastGenerationId?: string
		}>
		return apiLike.getLastRequestId?.() ?? apiLike.lastGenerationId
	}

	private async handleContextWindowExceededError(): Promise<void> {
		const apiConversationHistory = this.messageStateHandler.getApiConversationHistory()

		// Run PreCompact hook before truncation
		const hooksEnabled = getHooksEnabledSafe()
		if (hooksEnabled) {
			try {
				// Calculate what the new deleted range will be
				const deletedRange = this.calculatePreCompactDeletedRange(apiConversationHistory)

				// Execute hook - throws HookCancellationError if cancelled
				await executePreCompactHookWithCleanup({
					taskId: this.taskId,
					ulid: this.ulid,
					apiConversationHistory,
					conversationHistoryDeletedRange: this.taskState.conversationHistoryDeletedRange,
					contextManager: this.contextManager,
					skycodeMessages: this.messageStateHandler.getSkycodeMessages(),
					messageStateHandler: this.messageStateHandler,
					compactionStrategy: "standard-truncation-lastquarter",
					deletedRange,
					say: this.say.bind(this),
					setActiveHookExecution: async (hookExecution: HookExecution | undefined) => {
						if (hookExecution) {
							await this.setActiveHookExecution(hookExecution)
						}
					},
					clearActiveHookExecution: this.clearActiveHookExecution.bind(this),
					postStateToWebview: this.postStateToWebview.bind(this),
					taskState: this.taskState,
					cancelTask: this.cancelTask.bind(this),
					hooksEnabled: true,
				})
			} catch (error) {
				// If hook was cancelled, re-throw to stop compaction
				if (error instanceof HookCancellationError) {
					throw error
				}

				// Graceful degradation: Log error but continue with truncation
				Logger.error("[PreCompact] Hook execution failed:", error)
			}
		}

		// Proceed with standard truncation
		const newDeletedRange = this.contextManager.getNextTruncationRange(
			apiConversationHistory,
			this.taskState.conversationHistoryDeletedRange,
			"quarter", // Force aggressive truncation
		)

		this.taskState.conversationHistoryDeletedRange = newDeletedRange

		await this.messageStateHandler.saveSkycodeMessagesAndUpdateHistory()
		await this.contextManager.triggerApplyStandardContextTruncationNoticeChange(
			Date.now(),
			await ensureTaskDirectoryExists(this.taskId),
			apiConversationHistory,
		)

		this.taskState.didAutomaticallyRetryFailedApiRequest = true
	}

	async *attemptApiRequest(previousApiReqIndex: number): ApiStream {
		this.syncApiHandlerFromSettings()

		// Wait for MCP servers to be connected before generating system prompt
		await pWaitFor(() => this.mcpHub.isConnecting !== true, {
			timeout: 10_000,
		}).catch(() => {
			Logger.error("MCP servers failed to connect in time")
		})

		const providerInfo = this.getCurrentProviderInfo()
		const ide = (await HostProvider.env.getHostVersion({})).platform || "Unknown"
		const browserSettings = this.stateManager.getGlobalSettingsKey("browserSettings")
		const disableBrowserTool = browserSettings.disableToolUse ?? false
		// skycode browser tool uses image recognition for navigation (requires model image support).
		const modelSupportsBrowserUse = providerInfo.model.info.supportsImages ?? false

		const supportsBrowserUse = modelSupportsBrowserUse && !disableBrowserTool // only enable browser use if the model supports it and the user hasn't disabled it
		const preferredLanguageRaw = this.stateManager.getGlobalSettingsKey("preferredLanguage")
		const preferredLanguage = getLanguageKey(preferredLanguageRaw as LanguageDisplay)
		const alwaysThinkInPreferredLanguage = this.stateManager.getGlobalSettingsKey("alwaysThinkInPreferredLanguage")
		const preferredLanguageInstructions = preferredLanguage
			? `# Preferred Language\n\nSpeak in ${preferredLanguage}.${
					alwaysThinkInPreferredLanguage
						? `\n\nCRITICAL: You MUST also THINK in ${preferredLanguage} inside the <thinking> tags. This is a STRICT requirement.`
						: ""
				}`
			: ""

		const { globalToggles, localToggles } = await refreshSkycodeRulesToggles(this.controller, this.cwd)

		const evaluationContext = await RuleContextBuilder.buildEvaluationContext({
			cwd: this.cwd,
			messageStateHandler: this.messageStateHandler,
			workspaceManager: this.workspaceManager,
		})

		const globalSkycodeRulesFilePath = await ensureRulesDirectoryExists()
		const globalRules = await getGlobalSkycodeRules(globalSkycodeRulesFilePath, globalToggles, { evaluationContext })
		const globalSkycodeRulesFileInstructions = globalRules.instructions
		// [SKYCODE] Правила с `priority: critical` дублируем в environment_details рядом с
		// `# Current Mode`, иначе они проигрывают напоминанию о режиме: то стоит возле последней
		// реплики пользователя, а правила — один раз в конце системного промпта.
		this.criticalRulesReminder = truncateCriticalRules(globalRules.criticalContent)

		const localRules = await getLocalSkycodeRules(this.cwd, localToggles, { evaluationContext })
		const localSkycodeRulesFileInstructions = localRules.instructions

		const skycodeIgnoreContent = this.skycodeIgnoreController.skycodeIgnoreContent
		let skycodeIgnoreInstructions: string | undefined
		if (skycodeIgnoreContent) {
			skycodeIgnoreInstructions = formatResponse.skycodeIgnoreInstructions(skycodeIgnoreContent)
		}

		// Prepare multi-root workspace information if enabled
		let workspaceRoots: Array<{ path: string; name: string; vcs?: string }> | undefined
		const multiRootEnabled = isMultiRootEnabled(this.stateManager)
		if (multiRootEnabled && this.workspaceManager) {
			workspaceRoots = this.workspaceManager.getRoots().map((root) => ({
				path: root.path,
				name: root.name || path.basename(root.path), // Fallback to basename if name is undefined
				vcs: root.vcs as string | undefined, // Cast VcsType to string
			}))
		}

		// Discover and filter available skills (gated by skillsEnabled setting)
		const skillsEnabled = this.stateManager.getGlobalSettingsKey("skillsEnabled") ?? false
		const allSkills = skillsEnabled ? await discoverSkills(this.cwd) : []
		const resolvedSkills = getAvailableSkills(allSkills)

		// Filter skills by toggle state (enabled by default)
		const globalSkillsToggles = this.stateManager.getGlobalSettingsKey("globalSkillsToggles") ?? {}
		const localSkillsToggles = this.stateManager.getWorkspaceStateKey("localSkillsToggles") ?? {}
		const availableSkills = resolvedSkills.filter((skill) => {
			const toggles = skill.source === "global" ? globalSkillsToggles : localSkillsToggles
			// If toggle exists, use it; otherwise default to enabled (true)
			return toggles[skill.path] !== false
		})

		// Snapshot editor tabs so prompt tools can decide whether to include
		// filetype-specific instructions (e.g. notebooks) without adding bespoke flags.
		const openTabPaths = (await HostProvider.window.getOpenTabs({})).paths || []
		const visibleTabPaths = (await HostProvider.window.getVisibleTabs({})).paths || []
		const cap = 50
		const editorTabs = {
			open: openTabPaths.slice(0, cap),
			visible: visibleTabPaths.slice(0, cap),
		}

		// Get compact git status for context
		const gitStatusRaw = await getGitStatusCompact(this.cwd)
		const gitStatus = gitStatusRaw
			? {
					branch: gitStatusRaw.branch,
					hasChanges: gitStatusRaw.hasChanges,
					summary: gitStatusRaw.summary,
				}
			: undefined

		const promptContext: SystemPromptContext = {
			cwd: this.cwd,
			ide,
			providerInfo,
			editorTabs,
			gitStatus,
			supportsBrowserUse,
			supportsEditorDiagnostics: HostProvider.get().hostBridge.diagnosticsSource === "editor",
			mcpHub: this.mcpHub,
			skills: availableSkills,
			focusChainSettings: this.stateManager.getGlobalSettingsKey("focusChainSettings"),
			globalSkycodeRulesFileInstructions,
			localSkycodeRulesFileInstructions,
			skycodeIgnoreInstructions,
			preferredLanguageInstructions,
			preferredLanguage,
			alwaysThinkInPreferredLanguage,
			browserSettings: this.stateManager.getGlobalSettingsKey("browserSettings"),
			yoloModeToggled: this.stateManager.getGlobalSettingsKey("yoloModeToggled"),
			strictPlanModeEnabled: this.stateManager.getGlobalSettingsKey("strictPlanModeEnabled"),
			skycodeWebToolsEnabled: this.stateManager.getGlobalSettingsKey("skycodeWebToolsEnabled"),
			isMultiRootEnabled: multiRootEnabled,
			workspaceRoots,
			enableNativeToolCalls:
				providerInfo.model.info.apiFormat === ApiFormat.OPENAI_RESPONSES ||
				providerInfo.providerId === "gigachat" ||
				this.stateManager.getGlobalStateKey("nativeToolCallEnabled"),
			enableParallelToolCalling: this.stateManager.getGlobalSettingsKey("enableParallelToolCalling"),
			terminalExecutionMode: this.terminalExecutionMode,
			useSimplifiedEditTools: this.stateManager.getGlobalSettingsKey("lightweightMode") === true,
			lightweightMode: this.stateManager.getGlobalSettingsKey("lightweightMode"),
			mode: this.getMode(),
			memoryEnabled: this.stateManager.getGlobalSettingsKey("memoryEnabled") === true,
			contextTrimRelease: this.stateManager.getGlobalSettingsKey("contextTrim") === "auto",
			workflowTools: getRequestedWorkflowTools(this.messageStateHandler.getApiConversationHistory()),
		}

		// [SKYCODE] Сработавшие условные правила больше не печатаются в чат.
		// Системный промпт пересобирается на каждый запрос, поэтому строка «Применены условные
		// правила» выпускалась перед каждым шагом агента и забивала ленту одинаковыми баннерами.
		// Информация осталась в логе — там она нужна для разбора, а в чате только мешала.
		const activatedConditionalRules = [...globalRules.activatedConditionalRules, ...localRules.activatedConditionalRules]
		const conditionalRulesKey = activatedConditionalRules
			.map((rule) => rule.name)
			.sort()
			.join("|")
		if (conditionalRulesKey && conditionalRulesKey !== this.lastReportedConditionalRules) {
			Logger.log(`[Task] Conditional rules applied: ${conditionalRulesKey}`)
		}
		this.lastReportedConditionalRules = conditionalRulesKey

		const { systemPrompt: basePrompt, tools, budget } = await getSystemPrompt(promptContext)
		// [SKYCODE] Память дописываем в конец готового промпта: так она есть во всех вариантах
		// (qwen, generic, native…) без правки шаблонов. Пусто — блока нет.
		const memoryBlock = promptContext.memoryEnabled ? await MemoryStore.get().renderForPrompt(this.cwd) : ""
		// [SKYCODE] Подрезка контекста (этап 3): модель знает про метки [ctx:rN] и release. Короткий блок
		// в конце промпта — так он есть во всех вариантах шаблонов, как и память
		const trimBlock = promptContext.contextTrimRelease ? CONTEXT_RELEASE_INSTRUCTIONS : ""
		const systemPrompt = [basePrompt, memoryBlock, trimBlock].filter(Boolean).join("\n\n")
		this.useNativeToolCalls = !!tools?.length
		this.lastSystemPromptChars = systemPrompt.length
		this.lastToolsChars = tools?.length ? JSON.stringify(tools).length : 0
		this.taskState.explorationTrace.contextBudget(this.taskState.apiRequestCount, "prompt-budget", {
			...budget, memoryChars: memoryBlock.length, releaseChars: trimBlock.length,
			totalChars: this.lastSystemPromptChars, nativeToolsChars: this.lastToolsChars,
		})

		const contextManagementMetadata = await this.contextManager.getNewContextMessagesAndMetadata(
			this.messageStateHandler.getApiConversationHistory(),
			this.messageStateHandler.getSkycodeMessages(),
			this.api,
			this.taskState.conversationHistoryDeletedRange,
			previousApiReqIndex,
			await ensureTaskDirectoryExists(this.taskId),
			// [SKYCODE] Сводка вместо обрезки половины истории — для всех моделей, не только «новых»
			this.stateManager.getGlobalSettingsKey("useAutoCondense"),
		)

		if (contextManagementMetadata.updatedConversationHistoryDeletedRange) {
			this.taskState.conversationHistoryDeletedRange = contextManagementMetadata.conversationHistoryDeletedRange
			await this.messageStateHandler.saveSkycodeMessagesAndUpdateHistory()
			// saves task history item which we use to keep track of conversation history deleted range
		}

		// Response API requires native tool calls to be enabled
		// [SKYCODE] Слот на запрос к модели: ждём в очереди, если уже идёт максимум стримов.
		let releaseSlot: () => void = () => {}
		if (this.apiSlotLimiter) {
			// [SKYCODE] Вес запроса — фактический вход этого запроса + ожидаемый выход
			const estimatedTokens = estimateApiRequestTokens(
				systemPrompt,
				contextManagementMetadata.truncatedConversationHistory,
				tools,
				this.api.getModel().info.maxTokens,
			)
			const acquiring = this.apiSlotLimiter.acquire(this.taskId, this.abortController.signal, estimatedTokens)
			if (this.apiSlotLimiter.isQueued(this.taskId)) {
				this.taskState.isWaitingForApiSlot = true
				void this.postStateToWebview()
			}
			try {
				const rawRelease = await acquiring
				releaseSlot = () => {
					rawRelease()
					if (this.apiSlotRelease === releaseSlot) {
						this.apiSlotRelease = undefined
					}
				}
				this.apiSlotRelease = releaseSlot
			} catch {
				// Отмена, пока стояли в очереди: из очереди уже вышли, слота нет
				throw new Error("Skycode instance aborted")
			} finally {
				if (this.taskState.isWaitingForApiSlot) {
					this.taskState.isWaitingForApiSlot = false
					void this.postStateToWebview()
				}
			}
		}

		try {
			const stream = this.api.createMessage(systemPrompt, contextManagementMetadata.truncatedConversationHistory, tools)

			const iterator = stream[Symbol.asyncIterator]()

			try {
				// awaiting first chunk to see if it will throw an error
				this.taskState.isWaitingForFirstChunk = true
				const firstChunk = await iterator.next()
				if (!firstChunk.done && !this.abortController.signal.aborted && this.onFirstApiResponse) {
					const callback = this.onFirstApiResponse
					this.onFirstApiResponse = undefined
					// The primary request already owns its slot.
					callback(this, this.abortController.signal)
				}
				yield firstChunk.value
				this.taskState.isWaitingForFirstChunk = false
			} catch (error) {
				// [SKYCODE] Не держим слот, пока ждём пользователя/повтор
				if (!this.abortController.signal.aborted) {
					this.taskState.toolDiagnostics.record("provider", "first-chunk-failed", {
						request: this.taskState.apiRequestCount,
						mistakes: this.taskState.consecutiveMistakeCount,
					})
					this.apiSlotLimiter?.reportPressure(error)
				}
				releaseSlot()
				const isContextWindowExceededError = checkContextWindowExceededError(error)
				const { model, providerId } = this.getCurrentProviderInfo()
				const skycodeError = SkycodeError.transform(error, model.id, providerId)
				Logger.error(`[Task] API request failed (${providerId}/${model.id}):`, skycodeError.message)

				if (isContextWindowExceededError && !this.taskState.didAutomaticallyRetryFailedApiRequest) {
					await this.handleContextWindowExceededError()
				} else {
					// request failed after retrying automatically once, ask user if they want to retry again
					// note that this api_req_failed ask is unique in that we only present this option if the api hasn't streamed any content yet (ie it fails on the first chunk due), as it would allow them to hit a retry button. However if the api failed mid-stream, it could be in any arbitrary state where some tools may have executed, so that error is handled differently and requires cancelling the task entirely.

					if (isContextWindowExceededError) {
						const truncatedConversationHistory = this.contextManager.getTruncatedMessages(
							this.messageStateHandler.getApiConversationHistory(),
							this.taskState.conversationHistoryDeletedRange,
						)

						// If the conversation has more than 3 messages, we can truncate again. If not, then the conversation is bricked.
						// ToDo: Allow the user to change their input if this is the case.
						if (truncatedConversationHistory.length > 3) {
							skycodeError.message =
								"Context window exceeded. Click retry to truncate the conversation and try again."
							this.taskState.didAutomaticallyRetryFailedApiRequest = false
						}
					}

					const streamingFailedMessage = skycodeError.serialize()

					// Update the 'api_req_started' message to reflect final failure before asking user to manually retry
					const lastApiReqStartedIndex = findLastIndex(
						this.messageStateHandler.getSkycodeMessages(),
						(m) => m.say === "api_req_started",
					)
					if (lastApiReqStartedIndex !== -1) {
						const skycodeMessages = this.messageStateHandler.getSkycodeMessages()
						const currentApiReqInfo: SkycodeApiReqInfo = JSON.parse(
							skycodeMessages[lastApiReqStartedIndex].text || "{}",
						)
						delete currentApiReqInfo.retryStatus

						await this.messageStateHandler.updateSkycodeMessage(lastApiReqStartedIndex, {
							text: JSON.stringify({
								...currentApiReqInfo, // Spread the modified info (with retryStatus removed)
								// cancelReason: "retries_exhausted", // Indicate that automatic retries failed
								streamingFailedMessage,
							} satisfies SkycodeApiReqInfo),
						})
						// this.ask will trigger postStateToWebview, so this change should be picked up.
					}

					const isAuthError = skycodeError.isErrorType(SkycodeErrorType.Auth)

					let response: SkycodeAskResponse
					// Skip auto-retry for auth errors
					if (!isAuthError && this.taskState.autoRetryAttempts < 3) {
						// Auto-retry enabled with max 3 attempts: automatically approve the retry
						this.taskState.autoRetryAttempts++

						// Calculate delay: 2s, 4s, 8s
						const delay = 2000 * 2 ** (this.taskState.autoRetryAttempts - 1)

						await updateApiReqMsg({
							messageStateHandler: this.messageStateHandler,
							lastApiReqIndex: lastApiReqStartedIndex,
							inputTokens: 0,
							outputTokens: 0,
							cacheWriteTokens: 0,
							cacheReadTokens: 0,
							totalCost: undefined,
							api: this.api,
							cancelReason: "streaming_failed",
							streamingFailedMessage,
						})
						await this.messageStateHandler.saveSkycodeMessagesAndUpdateHistory()
						await this.postStateToWebview()

						response = "yesButtonClicked"
						await this.say(
							"error_retry",
							JSON.stringify({
								attempt: this.taskState.autoRetryAttempts,
								maxAttempts: 3,
								delaySeconds: delay / 1000,
								errorMessage: streamingFailedMessage,
							}),
						)

						// Clear streamingFailedMessage now that error_retry contains it
						// This prevents showing the error in both ErrorRow and error_retry
						const autoRetryApiReqIndex = findLastIndex(
							this.messageStateHandler.getSkycodeMessages(),
							(m) => m.say === "api_req_started",
						)
						if (autoRetryApiReqIndex !== -1) {
							const skycodeMessages = this.messageStateHandler.getSkycodeMessages()
							const currentApiReqInfo: SkycodeApiReqInfo = JSON.parse(
								skycodeMessages[autoRetryApiReqIndex].text || "{}",
							)
							delete currentApiReqInfo.streamingFailedMessage
							await this.messageStateHandler.updateSkycodeMessage(autoRetryApiReqIndex, {
								text: JSON.stringify(currentApiReqInfo),
							})
						}

						await setTimeoutPromise(delay)
					} else {
						// Show error_retry with failed flag to indicate all retries exhausted (but not for auth errors)
						if (!isAuthError) {
							await this.say(
								"error_retry",
								JSON.stringify({
									attempt: 3,
									maxAttempts: 3,
									delaySeconds: 0,
									failed: true, // Special flag to indicate retries exhausted
									errorMessage: streamingFailedMessage,
								}),
							)
						}
						// Clear large context after exhausting retries to prevent context overflow
						await this.clearLargeSessionContext()
						const askResult = await this.ask("api_req_failed", streamingFailedMessage)
						response = askResult.response
						if (response === "yesButtonClicked") {
							this.taskState.autoRetryAttempts = 0
						}
					}

					if (response !== "yesButtonClicked") {
						// this will never happen since if noButtonClicked, we will clear current task, aborting this instance
						throw new Error("API request failed")
					}

					// Clear streamingFailedMessage when user manually retries
					const manualRetryApiReqIndex = findLastIndex(
						this.messageStateHandler.getSkycodeMessages(),
						(m) => m.say === "api_req_started",
					)
					if (manualRetryApiReqIndex !== -1) {
						const skycodeMessages = this.messageStateHandler.getSkycodeMessages()
						const currentApiReqInfo: SkycodeApiReqInfo = JSON.parse(
							skycodeMessages[manualRetryApiReqIndex].text || "{}",
						)
						delete currentApiReqInfo.streamingFailedMessage
						await this.messageStateHandler.updateSkycodeMessage(manualRetryApiReqIndex, {
							text: JSON.stringify(currentApiReqInfo),
						})
					}

					await this.say("api_req_retried")

					// Reset the automatic retry flag so the request can proceed
					this.taskState.didAutomaticallyRetryFailedApiRequest = false
				}
				// delegate generator output from the recursive call
				yield* this.attemptApiRequest(previousApiReqIndex)
				return
			}

			// no error, so we can continue to yield all remaining chunks
			// (needs to be placed outside of try/catch since it we want caller to handle errors not with api_req_failed as that is reserved for first chunk failures only)
			// this delegates to another generator or iterable object. In this case, it's saying "yield all remaining values from this iterator". This effectively passes along all subsequent chunks from the original stream.
			try {
				yield* iterator
			} catch (error) {
				// [SKYCODE] Сбой в середине стрима: давление — лимитеру, ошибку отдаём вызывающему как раньше
				if (!this.abortController.signal.aborted) {
					this.apiSlotLimiter?.reportPressure(error)
				}
				throw error
			}
			// [SKYCODE] Стрим отдался целиком без отмены — шаг к восстановлению параллелизма
			if (!this.abortController.signal.aborted) {
				this.apiSlotLimiter?.reportSuccess()
			}
		} finally {
			releaseSlot()
		}
	}

	async presentAssistantMessage() {
		if (this.taskState.abort) {
			throw new Error("Skycode instance aborted")
		}

		// If we're locked, mark pending and return
		// Complete tool blocks can proceed to acquire the lock and execute
		if (this.taskState.presentAssistantMessageLocked) {
			this.taskState.presentAssistantMessageHasPendingUpdates = true
			return
		}

		this.taskState.presentAssistantMessageLocked = true
		this.taskState.presentAssistantMessageHasPendingUpdates = false

		if (this.taskState.currentStreamingContentIndex >= this.taskState.assistantMessageContent.length) {
			// this may happen if the last content block was completed before streaming could finish. if streaming is finished, and we're out of bounds then this means we already presented/executed the last content block and are ready to continue to next request
			if (this.taskState.didCompleteReadingStream) {
				this.taskState.userMessageContentReady = true
			}
			this.taskState.presentAssistantMessageLocked = false
			return
			//throw new Error("No more content blocks to stream! This shouldn't happen...") // remove and just return after testing
		}

		const block = cloneDeep(this.taskState.assistantMessageContent[this.taskState.currentStreamingContentIndex]) // need to create copy bc while stream is updating the array, it could be updating the reference block properties too
		switch (block.type) {
			case "text": {
				// Skip text rendering if tool was rejected, or if a tool was already used and parallel calling is disabled
				if (this.taskState.didRejectTool || (!this.isParallelToolCallingEnabled() && this.taskState.didAlreadyUseTool)) {
					break
				}
				let content = block.content
				if (content) {
					// (have to do this for partial and complete since sending content in thinking tags to markdown renderer will automatically be removed)
					// Remove end substrings of <thinking or </thinking (below xml parsing is only for opening tags)
					// (this is done with the xml parsing below now, but keeping here for reference)
					// content = content.replace(/<\/?t(?:h(?:i(?:n(?:k(?:i(?:n(?:g)?)?)?)?)?)?)?$/, "")
					// Remove all instances of <thinking> (with optional line break after) and </thinking> (with optional line break before)
					// - Needs to be separate since we dont want to remove the line break before the first tag
					// - Needs to happen before the xml parsing below
					content = content.replace(/<thinking>\s?/g, "")
					content = content.replace(/\s?<\/thinking>/g, "")

					// Remove all instances of <think> tags (alternative to <thinking>, some models are trained to use this tag instead)
					content = content.replace(/<think>\s?/g, "")
					content = content.replace(/\s?<\/think>/g, "")

					// New claude models tend to output <function_calls> tags which we don't want to show in the chat
					content = content.replace(/<function_calls>\s?/g, "")
					content = content.replace(/\s?<\/function_calls>/g, "")

					// Remove partial XML tag at the very end of the content (for tool use and thinking tags)
					// (prevents scrollview from jumping when tags are automatically removed)
					const lastOpenBracketIndex = content.lastIndexOf("<")
					if (lastOpenBracketIndex !== -1) {
						const possibleTag = content.slice(lastOpenBracketIndex)
						// Check if there's a '>' after the last '<' (i.e., if the tag is complete) (complete thinking and tool tags will have been removed by now)
						const hasCloseBracket = possibleTag.includes(">")
						if (!hasCloseBracket) {
							// Extract the potential tag name
							let tagContent: string
							if (possibleTag.startsWith("</")) {
								tagContent = possibleTag.slice(2).trim()
							} else {
								tagContent = possibleTag.slice(1).trim()
							}
							// Check if tagContent is likely an incomplete tag name (letters and underscores only)
							const isLikelyTagName = /^[a-zA-Z_]+$/.test(tagContent)
							// Preemptively remove < or </ to keep from these artifacts showing up in chat (also handles closing thinking tags)
							const isOpeningOrClosing = possibleTag === "<" || possibleTag === "</"
							// If the tag is incomplete and at the end, remove it from the content
							if (isOpeningOrClosing || isLikelyTagName) {
								content = content.slice(0, lastOpenBracketIndex).trim()
							}
						}
					}
				}

				if (!block.partial) {
					// Some models add code block artifacts (around the tool calls) which show up at the end of text content
					// matches ``` with at least one char after the last backtick, at the end of the string
					const match = content?.trimEnd().match(/```[a-zA-Z0-9_-]+$/)
					if (match) {
						const matchLength = match[0].length
						content = content.trimEnd().slice(0, -matchLength)
					}
				}

				await this.say("text", content, undefined, undefined, block.partial)
				break
			}
			case "tool_use":
				// Pipeline: tool_execution
				this._session?.pipeline.setStage("tool_execution", block.name)
				await this.toolExecutor.executeTool(block)
				break
		}

		/*
		Seeing out of bounds is fine, it means that the next tool call is being built up and ready to add to assistantMessageContent to present.
		When you see the UI inactive during this, it means that a tool is breaking without presenting any UI. For example the write_to_file tool was breaking when relpath was undefined, and for invalid relpath it never presented UI.
		*/
		this.taskState.presentAssistantMessageLocked = false // this needs to be placed here, if not then calling this.presentAssistantMessage below would fail (sometimes) since it's locked
		// NOTE: when tool is rejected, iterator stream is interrupted and it waits for userMessageContentReady to be true. Future calls to present will skip execution since didRejectTool and iterate until contentIndex is set to message length and it sets userMessageContentReady to true itself (instead of preemptively doing it in iterator)
		// Also advance when a tool was used and parallel calling is disabled
		if (
			!block.partial ||
			this.taskState.didRejectTool ||
			(!this.isParallelToolCallingEnabled() && this.taskState.didAlreadyUseTool)
		) {
			// block is finished streaming and executing
			if (this.taskState.currentStreamingContentIndex === this.taskState.assistantMessageContent.length - 1) {
				// its okay that we increment if !didCompleteReadingStream, it'll just return bc out of bounds and as streaming continues it will call presentAssistantMessage if a new block is ready. if streaming is finished then we set userMessageContentReady to true when out of bounds. This gracefully allows the stream to continue on and all potential content blocks be presented.
				// last block is complete and it is finished executing
				this.taskState.userMessageContentReady = true // will allow pwaitfor to continue
			}

			// call next block if it exists (if not then read stream will call it when its ready)
			this.taskState.currentStreamingContentIndex++ // need to increment regardless, so when read stream calls this function again it will be streaming the next block

			if (this.taskState.currentStreamingContentIndex < this.taskState.assistantMessageContent.length) {
				// there are already more content blocks to stream, so we'll call this function ourselves
				await this.presentAssistantMessage()
				return
			}
		}
		// block is partial, but the read stream may have finished
		if (this.taskState.presentAssistantMessageHasPendingUpdates) {
			await this.presentAssistantMessage()
		}
	}

	/**
	 * Truncate large *plain-text* messages in the conversation tail (excluding the last N) after
	 * exhausted retries, to keep the context window from overflowing on the next attempt.
	 *
	 * IMPORTANT: only messages whose `text` is free-form prose are touched. Many SkycodeMessage
	 * variants store a serialized JSON payload in `text` (api_req_started -> SkycodeApiReqInfo,
	 * tool / use_mcp_server / browser_action / api_req_failed / etc.) — replacing those with a
	 * placeholder string would crash the webview at JSON.parse(message.text). The whitelist
	 * below covers the only kinds where `text` is safe to overwrite. The last N messages stay
	 * intact so the model still has fresh dialogue context.
	 */
	private async clearLargeSessionContext(): Promise<void> {
		const skycodeMessages = this.messageStateHandler.getSkycodeMessages()
		const keepLast = 10
		const maxSizeChars = 5000
		const maxImages = 2

		if (skycodeMessages.length <= keepLast) {
			return
		}

		// `text` here is plain prose — safe to truncate.
		const PLAIN_TEXT_SAYS: ReadonlySet<SkycodeSay> = new Set<SkycodeSay>([
			"text",
			"user_feedback",
			"reasoning",
			"completion_result",
		])
		// `text` here is plain prose — safe to truncate.
		const PLAIN_TEXT_ASKS: ReadonlySet<SkycodeAsk> = new Set<SkycodeAsk>([
			"followup",
			"plan_mode_respond",
			"completion_result",
			"resume_task",
			"resume_completed_task",
		])

		const isPlainText = (msg: SkycodeMessage) =>
			(msg.type === "say" && PLAIN_TEXT_SAYS.has(msg.say as SkycodeSay)) ||
			(msg.type === "ask" && PLAIN_TEXT_ASKS.has(msg.ask as SkycodeAsk))

		const tailStart = skycodeMessages.length - keepLast
		let truncatedCount = 0

		const rebuilt = skycodeMessages.map((msg, i) => {
			if (i >= tailStart) {
				return msg
			}
			const textLen = (msg.text || "").length
			const imagesCount = msg.images?.length ?? 0
			const canTruncateText = textLen > maxSizeChars && isPlainText(msg)
			const canTrimImages = imagesCount > maxImages
			if (!canTruncateText && !canTrimImages) {
				return msg
			}
			truncatedCount++
			const next = { ...msg }
			if (canTruncateText) {
				next.text = `[Large message truncated: ${textLen} chars → ${maxSizeChars} chars. Full context available in task history.]`
			}
			if (canTrimImages) {
				next.images = msg.images?.slice(0, maxImages) ?? []
			}
			return next
		})

		if (truncatedCount === 0) {
			return
		}

		await this.messageStateHandler.overwriteSkycodeMessages(rebuilt)
		await this.messageStateHandler.saveSkycodeMessagesAndUpdateHistory()
		await this.postStateToWebview()

		Logger.log(`[Task ${this.taskId}] Truncated ${truncatedCount} large messages after exhausted retries`)
	}

	/**
	 * [SKYCODE] Подрезка контекста по частям (core/context/context-management/contextTrim.ts).
	 * Уровень — по токенам прошлого запроса относительно порога автосжатия T. Подрезки копятся
	 * и применяются пачкой (кэш промпта сбрасывается с места первой правки). О пачке — строка
	 * say("context_trim") с кнопкой «Вернуть».
	 */
	/** [SKYCODE] Этап 2: список крупных блоков для модели — с 0,6 порога автосжатия и только в режиме auto */
	private buildContextLedger(): string | undefined {
		const usage = this.taskState.lastContextUsage
		if (!usage || this.stateManager.getGlobalSettingsKey("contextTrim") !== "auto") {
			return undefined
		}
		if (usage.usedTokens < usage.thresholdTokens * TRIM_SOFT_RATIO) {
			return undefined
		}
		try {
			const entries = this.contextManager.findLedgerEntries(
				this.messageStateHandler.getApiConversationHistory(),
				this.taskState.conversationHistoryDeletedRange,
				new Set(this.taskState.pendingReleases.map((r) => r.id)),
			)
			return formatLedger(entries, usage.usedTokens, usage.thresholdTokens) || undefined
		} catch (error) {
			Logger.error("[ContextTrim] ledger failed", error)
			return undefined
		}
	}

	private async maybeTrimContext(
		previousApiReqIndex: number,
	): Promise<{ usedTokens: number; thresholdTokens: number; savedTokens: number } | undefined> {
		if (previousApiReqIndex < 0 || this.stateManager.getGlobalSettingsKey("contextTrim") === "off") {
			return undefined
		}
		const skycodeMessages = this.messageStateHandler.getSkycodeMessages()
		const timestamp = skycodeMessages[previousApiReqIndex]?.ts
		if (!timestamp) {
			return undefined
		}
		try {
			const usedTokens = this.contextManager.getPreviousRequestTokens(skycodeMessages, previousApiReqIndex)
			const thresholdTokens = getAutoCompactThresholdTokens(
				this.api,
				this.stateManager.getGlobalSettingsKey("autoCondenseThreshold") as number | undefined,
			)
			const level = levelFor(usedTokens, thresholdTokens)
			this.taskState.lastContextUsage = { usedTokens, thresholdTokens }
			const apiHistory = this.messageStateHandler.getApiConversationHistory()
			const deletedRange = this.taskState.conversationHistoryDeletedRange

			// [SKYCODE] Этап 3: просьбы модели (release) применяются на любом уровне — модель решила сама,
			// часто по просьбе пользователя. Блоки из последних 3 ходов ждут в очереди (не дольше 10 запросов).
			let releaseCandidates: TrimCandidate[] = []
			if (this.taskState.pendingReleases.length > 0 && this.stateManager.getGlobalSettingsKey("contextTrim") === "auto") {
				const resolution = this.contextManager.resolveReleases(apiHistory, deletedRange, this.taskState.pendingReleases)
				releaseCandidates = resolution.candidates
				const waiting = new Set(resolution.waiting.map((r) => r.id))
				this.taskState.pendingReleases = this.taskState.pendingReleases.filter(
					(r) => waiting.has(r.id) && this.taskState.apiRequestCount - r.addedAtRequest < 10,
				)
				if (resolution.dropped.length > 0) {
					Logger.log(`[ContextTrim] release ignored: ${resolution.dropped.map((r) => r.id).join(", ")}`)
				}
			}

			const ruleCandidates =
				level === TrimLevel.NONE ? [] : this.contextManager.findTrimCandidates(apiHistory, deletedRange, level)
			const ruleSaved = ruleCandidates.reduce((sum, c) => sum + c.tokensBefore - c.tokensAfter, 0)
			const requestsSinceLast =
				this.taskState.lastTrimApiRequestCount === undefined
					? Number.POSITIVE_INFINITY
					: this.taskState.apiRequestCount - this.taskState.lastTrimApiRequestCount
			const rulesDue = shouldApplyBatch({ level, lastLevel: this.taskState.lastTrimLevel, requestsSinceLast, savedTokens: ruleSaved })
			// Кэш всё равно сбрасывается ради release — заодно применяем и правила, если уровень их допускает
			const releasedKeys = new Set(releaseCandidates.map((c) => `${c.messageIndex}:${c.blockIndex}`))
			const candidates = [
				...releaseCandidates,
				...(rulesDue || releaseCandidates.length > 0
					? ruleCandidates.filter((c) => !releasedKeys.has(`${c.messageIndex}:${c.blockIndex}`))
					: []),
			]
			if (candidates.length === 0) {
				return { usedTokens, thresholdTokens, savedTokens: 0 }
			}
			const savedTokens = candidates.reduce((sum, c) => sum + c.tokensBefore - c.tokensAfter, 0)

			await this.contextManager.applyTrimBatch(candidates, apiHistory.length, timestamp, await ensureTaskDirectoryExists(this.taskId))
			if (candidates.length > releaseCandidates.length) {
				this.taskState.lastTrimApiRequestCount = this.taskState.apiRequestCount
				this.taskState.lastTrimLevel = level
			}
			// Заглушка read_file «не изменился, смотри прежнее чтение» могла бы сослаться на подрезанное чтение
			if (candidates.some((c) => c.tool === "read_file")) {
				this.taskState.readFileCache.clear()
			}

			const byRule = candidates.reduce<Record<string, number>>((acc, c) => {
				acc[c.rule] = (acc[c.rule] ?? 0) + 1
				return acc
			}, {})
			Logger.log(
				`[ContextTrim] level=${level} used=${usedTokens} T=${thresholdTokens} saved=${savedTokens} blocks=${candidates.length} ${JSON.stringify(byRule)}`,
			)

			const payload: ContextTrimSayPayload = {
				batch: timestamp,
				savedTokens,
				items: candidates.map((c) => ({
					rule: c.rule,
					tool: c.tool,
					target: c.target,
					tokens: c.tokensBefore - c.tokensAfter,
					note: c.note,
				})),
			}
			await this.say("context_trim", JSON.stringify(payload), undefined, undefined, false)
			return { usedTokens, thresholdTokens, savedTokens }
		} catch (error) {
			Logger.error("[ContextTrim] failed", error)
			return undefined
		}
	}

	async recursivelyMakeSkycodeRequests(userContent: SkycodeContent[], includeFileDetails: boolean = false): Promise<boolean> {
		// Check abort flag at the very start to prevent any execution after cancellation
		if (this.taskState.abort) {
			throw new Error("Task instance aborted")
		}

		// Session budget hard stop: if model ignored the exhaustion warning, end the loop
		if (this.taskState.sessionBudgetExhausted) {
			await this.say(
				"error",
				"Session budget exhausted — the model used up the tool calls allotted for this run. The task is paused; send a message to continue. Raise or disable the cap in the Session Budget setting.",
			)
			return true
		}

		this.syncApiHandlerFromSettings()

		// Increment API request counter for focus chain list management
		this.taskState.apiRequestCount++
		this.taskState.apiRequestsSinceLastTodoUpdate++

		// Used to know what models were used in the task if user wants to export metadata for error reporting purposes
		const { model, providerId, customPrompt, mode } = this.getCurrentProviderInfo()
		if (providerId && model.id) {
			try {
				await this.modelContextTracker.recordModelUsage(providerId, model.id, mode)
			} catch {}
		}

		const modelInfo: SkycodeMessageModelInfo = {
			modelId: model.id,
			providerId: providerId,
			mode: mode,
		}

		if (this.taskState.consecutiveMistakeCount >= this.stateManager.getGlobalSettingsKey("maxConsecutiveMistakes")) {
			this.taskState.toolDiagnostics.record("recovery", "mistake-limit", {
				request: this.taskState.apiRequestCount,
				mistakes: this.taskState.consecutiveMistakeCount,
			})
			const previousRequest = this.taskState.apiRequestCount - 1
			const lastTruncated = this.taskState.lastTruncatedToolFailure
			const lastDiagnostic = this.taskState.toolDiagnostics.snapshot().reverse().find(event =>
				new RegExp(`(?:^| )request=${previousRequest}(?: |$)`).test(event.text) &&
				/(?:stage=(?:validation|native-parse|delivery|provider) |code=(?:exception|result-error|no-tool|repeated-error|repetition-stop|truncated-xml)(?: |$))/.test(event.text),
			)
			const detail = lastTruncated?.request === previousRequest ? lastTruncated.detail : lastDiagnostic ? t("task.lastDiagnostic", { detail: lastDiagnostic.text.replace("[TOOL_DIAGNOSTIC] ", "") }) : ""
			const withDetail = (message: string) => detail ? `${message}\n\n${detail}` : message
			// In yolo mode, don't wait for user input - fail the task
			if (this.stateManager.getGlobalSettingsKey("yoloModeToggled")) {
				const errorMessage = t("task.mistakeLimitYolo", { count: this.taskState.consecutiveMistakeCount })
				await this.say("error", withDetail(errorMessage))
				// End the task loop with failure
				return true // didEndLoop = true, signals task completion/failure
			}

			const autoApprovalSettings = this.stateManager.getGlobalSettingsKey("autoApprovalSettings")
			if (autoApprovalSettings.enableNotifications) {
				showSystemNotification({
					taskId: this.taskId,
					subtitle: t("task.mistakeNotificationTitle"),
					message: t("task.mistakeNotification"),
				})
			}
			const { response, text, images, files } = await this.ask("mistake_limit_reached", withDetail(t("task.mistakeLimit")))
			if (response === "messageResponse") {
				// Display the user's message in the chat UI
				await this.say("user_feedback", text, images, files)

				// This userContent is for the *next* API call.
				const feedbackUserContent: SkycodeUserContent[] = []
				feedbackUserContent.push({
					type: "text",
					text: formatResponse.tooManyMistakes(text),
				})
				if (images && images.length > 0) {
					feedbackUserContent.push(...formatResponse.imageBlocks(images))
				}

				let fileContentString = ""
				if (files && files.length > 0) {
					fileContentString = await processFilesIntoText(files)
				}

				if (fileContentString) {
					feedbackUserContent.push({
						type: "text",
						text: fileContentString,
					})
				}

				userContent = feedbackUserContent
			}
			this.taskState.consecutiveMistakeCount = 0
			this.taskState.autoRetryAttempts = 0 // need to reset this if the user chooses to manually retry after the mistake limit is reached
		}

		// get previous api req's index to check token usage and determine if we need to truncate conversation history
		const previousApiReqIndex = findLastIndex(
			this.messageStateHandler.getSkycodeMessages(),
			(m) => m.say === "api_req_started",
		)

		// [SKYCODE] Подрезка по частям до решения о полном сжатии: если освободилось достаточно, сжатие не нужно
		const trim = this.taskState.currentlySummarizing ? undefined : await this.maybeTrimContext(previousApiReqIndex)

		// Determine if we should compact context window
		// Note: We delay context loading until we know if we're compacting (performance optimization)
		const useCompactPrompt = customPrompt === "compact" && isLocalModel(this.getCurrentProviderInfo())
		let shouldCompact = false
		const useAutoCondense = this.stateManager.getGlobalSettingsKey("useAutoCondense")

		if (useAutoCondense) {
			// When we initially trigger context cleanup, we increase the context window size, so we need state `currentlySummarizing`
			// to track if we've already started the context summarization flow. After summarizing, we increment
			// conversationHistoryDeletedRange to mask out the summarization-trigger user & assistant response messages
			if (this.taskState.currentlySummarizing) {
				this.taskState.currentlySummarizing = false

				if (this.taskState.conversationHistoryDeletedRange) {
					const [start, end] = this.taskState.conversationHistoryDeletedRange
					const apiHistory = this.messageStateHandler.getApiConversationHistory()

					// we want to increment the deleted range to remove the pre-summarization tool call output, with additional safety check
					const safeEnd = Math.min(end + 2, apiHistory.length - 1)
					if (end + 2 <= safeEnd) {
						this.taskState.conversationHistoryDeletedRange = [start, end + 2]
						await this.messageStateHandler.saveSkycodeMessagesAndUpdateHistory()
					}
				}
			} else {
				const autoCondenseThreshold = this.stateManager.getGlobalSettingsKey("autoCondenseThreshold") as
					| number
					| undefined
				shouldCompact = this.contextManager.shouldCompactContextWindow(
					this.messageStateHandler.getSkycodeMessages(),
					this.api,
					previousApiReqIndex,
					autoCondenseThreshold,
				)

				// Edge case: summarize_task tool call completes but user cancels next request before it finishes.
				// This results in currentlySummarizing being false, and we fail to update the context window token estimate.
				// Check active message count to avoid summarizing a summary (bad UX but doesn't break logic).
				if (shouldCompact && this.taskState.conversationHistoryDeletedRange) {
					const apiHistory = this.messageStateHandler.getApiConversationHistory()
					const activeMessageCount = apiHistory.length - this.taskState.conversationHistoryDeletedRange[1] - 1

					// IMPORTANT: We haven't appended the next user message yet, so the last message is an assistant message.
					// That's why we compare to even numbers (0, 2) rather than odd (1, 3).
					if (activeMessageCount <= 2) {
						shouldCompact = false
					}
				}

				// [SKYCODE] Подрезка уже освободила достаточно: без неё заполнение ниже 0,85 T — сжатие не нужно
				if (shouldCompact && trim && trim.usedTokens - trim.savedTokens < trim.thresholdTokens * TRIM_HARD_RATIO) {
					Logger.log(
						`[ContextTrim] auto-compact skipped: ${trim.usedTokens} - ${trim.savedTokens} < ${TRIM_HARD_RATIO} × ${trim.thresholdTokens}`,
					)
					shouldCompact = false
				}

				// Determine whether we can save enough tokens from context rewriting to skip auto-compact
				if (shouldCompact) {
					shouldCompact = await this.contextManager.attemptFileReadOptimization(
						this.messageStateHandler.getApiConversationHistory(),
						this.taskState.conversationHistoryDeletedRange,
						this.messageStateHandler.getSkycodeMessages(),
						previousApiReqIndex,
						await ensureTaskDirectoryExists(this.taskId),
					)
				}
			}
		}

		// Step-based forced compaction for weak/medium models:
		// If the model has used many API requests, force context compaction even if
		// token-based threshold hasn't been reached (weak models degrade before filling context).
		// [SKYCODE] Только при включённом авто-сжатии, и не сразу после предыдущего сжатия
		if (!shouldCompact && useAutoCondense) {
			const currentProviderInfo = this.getCurrentProviderInfo()
			const _modelTier = getModelCapabilityTier(currentProviderInfo.model.id, currentProviderInfo)
			const customSettings = {
				sessionBudgetMode: this.stateManager.getGlobalSettingsKey("sessionBudgetMode"),
				customMaxToolCallsPerTurn: this.stateManager.getGlobalSettingsKey("customMaxToolCallsPerTurn"),
				customMaxConsecutiveReadOnlyTools: this.stateManager.getGlobalSettingsKey("customMaxConsecutiveReadOnlyTools"),
				customForceCompactAfterSteps: this.stateManager.getGlobalSettingsKey("customForceCompactAfterSteps"),
			}
			const limits = getSessionLimitsForModel(currentProviderInfo.model.id, currentProviderInfo, customSettings)
			// [SKYCODE] Принудительно — только если контекст уже заполнен хотя бы наполовину до порога:
			// сводка почти пустого контекста теряет детали и ничего не освобождает
			const usedTokens = this.contextManager.getPreviousRequestTokens(
				this.messageStateHandler.getSkycodeMessages(),
				previousApiReqIndex,
			)
			const thresholdTokens = getAutoCompactThresholdTokens(
				this.api,
				this.stateManager.getGlobalSettingsKey("autoCondenseThreshold") as number | undefined,
			)
			if (
				this.taskState.apiRequestCount > 0 &&
				this.taskState.apiRequestCount % limits.forceCompactAfterSteps === 0 &&
				(this.taskState.lastCompactApiRequestCount === undefined ||
					this.taskState.apiRequestCount - this.taskState.lastCompactApiRequestCount >=
						limits.forceCompactAfterSteps) &&
				usedTokens >= thresholdTokens / 2
			) {
				shouldCompact = true
			}
		}

		// NOW load context based on compaction decision
		// This optimization avoids expensive context loading when using summarize_task
		let parsedUserContent: SkycodeContent[]
		let environmentDetails: string
		let skycoderulesError: boolean

		if (shouldCompact) {
			// When compacting, skip full context loading (use summarize_task instead)
			parsedUserContent = userContent
			environmentDetails = ""
			skycoderulesError = false
			this.taskState.lastAutoCompactTriggerIndex = previousApiReqIndex
			this.taskState.lastCompactApiRequestCount = this.taskState.apiRequestCount
		} else {
			// When NOT compacting, load full context with mentions parsing and slash commands
			;[parsedUserContent, environmentDetails, skycoderulesError] = await this.loadContext(
				userContent,
				includeFileDetails,
				useCompactPrompt,
			)
		}

		// error handling if the user uses the /newrule command & their .skycoderules is a file, for file read operations didnt work properly
		if (skycoderulesError === true) {
			await this.say(
				"error",
				"Issue with processing the /newrule command. Double check that, if '.skycoderules' already exists, it's a directory and not a file. Otherwise there was an issue referencing this file/directory.",
			)
		}

		// Replace userContent with parsed content that includes file details and command instructions.
		userContent = parsedUserContent

		// add environment details as its own text block, separate from tool results
		// do not add environment details to the message which we are compacting the context window
		if (environmentDetails) {
			userContent.push({ type: "text", text: environmentDetails })
		}

		if (shouldCompact) {
			userContent.push({
				type: "text",
				text: summarizeTask(
					this.stateManager.getGlobalSettingsKey("focusChainSettings"),
					this.cwd,
					isMultiRootEnabled(this.stateManager),
				),
			})
		}

		// getting verbose details is an expensive operation, it uses globby to top-down build file structure of project which for large projects can take a few seconds
		// for the best UX we show a placeholder api_req_started message with a loading spinner as this happens
		await this.say(
			"api_req_started",
			JSON.stringify({
				request: userContent.map((block) => formatContentBlockToMarkdown(block)).join("\n\n") + "\n\nLoading...",
			}),
		)

		await this.messageStateHandler.addToApiConversationHistory({
			role: "user",
			content: userContent,
		})

		// since we sent off a placeholder api_req_started message to update the webview while waiting to actually start the API request (to load potential details for example), we need to update the text of that message
		const lastApiReqIndex = findLastIndex(this.messageStateHandler.getSkycodeMessages(), (m) => m.say === "api_req_started")
		await this.messageStateHandler.updateSkycodeMessage(lastApiReqIndex, {
			text: JSON.stringify({
				request: userContent.map((block) => formatContentBlockToMarkdown(block)).join("\n\n"),
			} satisfies SkycodeApiReqInfo),
		})
		await this.postStateToWebview()

		try {
			const taskMetrics: {
				cacheWriteTokens: number
				cacheReadTokens: number
				inputTokens: number
				outputTokens: number
				totalCost: number | undefined
			} = { cacheWriteTokens: 0, cacheReadTokens: 0, inputTokens: 0, outputTokens: 0, totalCost: undefined }

			const abortStream = async (cancelReason: SkycodeApiReqCancelReason, streamingFailedMessage?: string) => {
				if (this.diffViewProvider.isEditing) {
					await this.diffViewProvider.revertChanges() // closes diff view
				}

				// Discard unexecuted tool previews even if an error message followed them.
				await this.discardInterruptedToolPreviews(lastApiReqIndex)
				// if last message is a partial we need to update and save it
				const lastMessage = this.messageStateHandler.getSkycodeMessages().at(-1)
				if (lastMessage && lastMessage.partial) {
					// lastMessage.ts = Date.now() DO NOT update ts since it is used as a key for virtuoso list
					lastMessage.partial = false
					// instead of streaming partialMessage events, we do a save and post like normal to persist to disk
					Logger.log("updating partial message", lastMessage)
				}
				// update api_req_started to have cancelled and cost, so that we can display the cost of the partial stream
				await updateApiReqMsg({
					messageStateHandler: this.messageStateHandler,
					lastApiReqIndex,
					inputTokens: taskMetrics.inputTokens,
					outputTokens: taskMetrics.outputTokens,
					cacheWriteTokens: taskMetrics.cacheWriteTokens,
					cacheReadTokens: taskMetrics.cacheReadTokens,
					totalCost: taskMetrics.totalCost,
					api: this.api,
					cancelReason,
					streamingFailedMessage,
				})
				await this.messageStateHandler.saveSkycodeMessagesAndUpdateHistory()

				// Let assistant know their response was interrupted for when task is resumed
				await this.messageStateHandler.addToApiConversationHistory({
					role: "assistant",
					content: [
						{
							type: "text",
							text:
								assistantMessage +
								`\n\n[${
									cancelReason === "streaming_failed"
										? "Response interrupted by API Error"
										: "Response interrupted by user"
								}]`,
						},
					],
					modelInfo,
					metrics: {
						tokens: {
							prompt: taskMetrics.inputTokens,
							completion: taskMetrics.outputTokens,
							cached: (taskMetrics.cacheWriteTokens ?? 0) + (taskMetrics.cacheReadTokens ?? 0),
						},
						cost: taskMetrics.totalCost,
					},
				})

				// signals to provider that it can retrieve the saved messages from disk, as abortTask can not be awaited on in nature
				this.taskState.didFinishAbortingStream = true
			}

			// reset streaming state
			this.taskState.currentStreamingContentIndex = 0
			this.taskState.assistantMessageContent = []
			this.taskState.didCompleteReadingStream = false
			this.taskState.userMessageContent = []
			this.taskState.userMessageContentReady = false
			this.taskState.didRejectTool = false
			this.taskState.didAlreadyUseTool = false
			this.taskState.presentAssistantMessageLocked = false
			this.taskState.presentAssistantMessageHasPendingUpdates = false
			this.taskState.didAutomaticallyRetryFailedApiRequest = false
			await this.diffViewProvider.reset()
			this.streamHandler.reset()
			this.taskState.toolUseIdMap.clear()
			this.taskState.errorPushedForCallIds.clear()

			const { toolUseHandler, reasonsHandler } = this.streamHandler.getHandlers()

			// Pipeline: calling_api
			this._session?.pipeline.setStage("calling_api")
			const stream = this.attemptApiRequest(previousApiReqIndex) // yields only if the first chunk is successful, otherwise will allow the user to retry the request (most likely due to rate limit error, which gets thrown on the first chunk)

			let assistantMessageId = ""
			let assistantMessage = "" // For UI display (includes XML)
			let assistantTextOnly = "" // For API history (text only, no tool XML)
			let assistantTextSignature: string | undefined

			// Pipeline: streaming
			this._session?.pipeline.setStage("streaming")
			this.taskState.isStreaming = true
			let didReceiveUsageChunk = false
			let streamObservation: import("../api/transform/stream-observation").StreamObservation | undefined
			const configuredMaxOutput = this.api.getModel().info.maxTokens

			// [SKYCODE] Страховка от зацикливания: один и тот же кусок текста много раз подряд
			let loopDetected = false
			try {
				const loopDetector = new RepetitionLoopDetector()
				for await (const chunk of stream) {
					switch (chunk.type) {
						case "observation":
							streamObservation = chunk.observation
							this.taskState.explorationTrace.stream(this.taskState.apiRequestCount, chunk.observation)
							continue
						case "usage":
							this.streamHandler.setRequestId(chunk.id)
							didReceiveUsageChunk = true
							taskMetrics.inputTokens += chunk.inputTokens
							taskMetrics.outputTokens += chunk.outputTokens
							taskMetrics.cacheWriteTokens += chunk.cacheWriteTokens ?? 0
							taskMetrics.cacheReadTokens += chunk.cacheReadTokens ?? 0
							taskMetrics.totalCost = chunk.totalCost ?? taskMetrics.totalCost
							break
						case "reasoning": {
							// Process the reasoning delta through the handler
							// Ensure details is always an array
							const details = chunk.details ? (Array.isArray(chunk.details) ? chunk.details : [chunk.details]) : []
							reasonsHandler.processReasoningDelta({
								id: chunk.id,
								reasoning: chunk.reasoning,
								signature: chunk.signature,
								details,
								redacted_data: chunk.redacted_data,
							})

							// fixes bug where cancelling task > aborts task > for loop may be in middle of streaming reasoning > say function throws error before we get a chance to properly clean up and cancel the task.
							if (!this.taskState.abort) {
								const thinkingBlock = reasonsHandler.getCurrentReasoning()
								if (thinkingBlock?.thinking && chunk.reasoning) {
									await this.say("reasoning", thinkingBlock.thinking, undefined, undefined, true)
								}
							}

							break
						}
						case "tool_calls": {
							// Accumulate tool use blocks in proper Anthropic format
							toolUseHandler.processToolUseDelta(
								{
									id: chunk.tool_call.function?.id,
									type: "tool_use",
									name: chunk.tool_call.function?.name,
									input: chunk.tool_call.function?.arguments,
									signature: chunk?.signature,
								},
								chunk.tool_call.call_id,
							)
							// Extract and store tool_use_id for creating proper ToolResultBlockParam
							// Use call_id as key to support multiple calls to the same tool
							if (chunk.tool_call.function?.id && chunk.tool_call.call_id) {
								this.taskState.toolUseIdMap.set(chunk.tool_call.call_id, chunk.tool_call.function.id)
							}

							this.processNativeToolCalls(assistantTextOnly, toolUseHandler.getPartialToolUsesAsContent())
							await this.presentAssistantMessage()
							break
						}
						case "text": {
							// If we have reasoning content, finalize it before processing text (only once)
							const currentReasoning = reasonsHandler.getCurrentReasoning()
							if (currentReasoning?.thinking && assistantMessage.length === 0) {
								// Complete the reasoning message (only once)
								await this.say("reasoning", currentReasoning.thinking, undefined, undefined, false)
							}
							if (chunk.signature) {
								assistantTextSignature = chunk.signature
							}
							if (chunk.id) {
								assistantMessageId = chunk.id
							}
							assistantMessage += chunk.text
							assistantTextOnly += chunk.text // Accumulate text separately
							// parse raw assistant message into content blocks
							const prevLength = this.taskState.assistantMessageContent.length

							this.taskState.assistantMessageContent = parseAssistantMessageV2(assistantMessage)

							if (this.taskState.assistantMessageContent.length > prevLength) {
								this.taskState.userMessageContentReady = false // new content we need to present, reset to false in case previous content set this to true
							}
							// Process the new text content as it streams in without awaiting for full message
							void this.presentAssistantMessage().catch((error) => {
								// Abort during stream teardown is expected; avoid unhandled rejection noise.
								if (error instanceof Error && error.message === "Skycode instance aborted") {
									return
								}
								Logger.debug("[Task] Failed to present message (async text stream): " + error)
							})
							break
						}
					}

					// Текст внутри вызова инструмента (содержимое write_to_file, diff и т.п.) в детектор не отдаём:
					// легитимно повторяющийся код/таблицы дали бы ложное срабатывание
					const lastContentBlock = this.taskState.assistantMessageContent.at(-1)
					const insideToolCall = chunk.type === "text" && lastContentBlock?.type === "tool_use"
					if (
						!loopDetected &&
						loopDetector.push(
							chunk.type === "reasoning"
								? chunk.reasoning
								: chunk.type === "text" && !insideToolCall
									? chunk.text
									: undefined,
						)
					) {
						loopDetected = true
						Logger.warn("[Task] Model output started repeating itself — stopping the response")
						this.api.abort?.()
						assistantMessage += "\n\n[Response stopped: it was repeating the same text]"
						this.taskState.userMessageContent.push({ type: "text", text: REPETITION_LOOP_NOTE })
						break
					}

					// present content to user - we don't want the stream to break if present fails, so we catch errors here
					await this.presentAssistantMessage().catch((error) =>
						Logger.debug("[Task] Failed to present message: " + error),
					)

					if (this.taskState.abort) {
						this.api.abort?.()
						if (!this.taskState.abandoned) {
							// only need to gracefully abort if this instance isn't abandoned (sometimes openrouter stream hangs, in which case this would affect future instances of skycode)
							await abortStream("user_cancelled")
						}
						break // aborts the stream
					}

					// Soft interrupt - stop stream but continue task (for interruptAndSend)
					if (this.taskState.softInterrupt) {
						this.api.abort?.()
						assistantMessage += "\n\n[Response interrupted by user]"
						this.taskState.userMessageContentReady = true // unblock pWaitFor
						break // exits stream loop but doesn't throw error
					}

					if (this.taskState.didRejectTool) {
						// userContent has a tool rejection, so interrupt the assistant's response to present the user's feedback
						assistantMessage += "\n\n[Response interrupted by user feedback]"
						// this.userMessageContentReady = true // instead of setting this preemptively, we allow the present iterator to finish and set userMessageContentReady when its ready
						break
					}

					// Interrupt stream if a tool was used and parallel calling is disabled
					// PREV: we need to let the request finish for openrouter to get generation details
					// UPDATE: it's better UX to interrupt the request at the cost of the api cost not being retrieved
					if (!this.isParallelToolCallingEnabled() && this.taskState.didAlreadyUseTool) {
						assistantMessage +=
							"\n\n[Response interrupted by a tool use result. Only one tool may be used at a time and should be placed at the end of the message.]"
						break
					}
				}
			} catch (error) {
				// If this was a soft interrupt (from interruptAndSend), don't treat as error
				if (this.taskState.softInterrupt || this.taskState.pendingUserMessage) {
					// Just continue - the stream was intentionally interrupted
					this.taskState.isStreaming = false
					return false // will continue the task loop
				}
				// abandoned happens when extension is no longer waiting for the skycode instance to finish aborting (error is thrown here when any function in the for loop throws due to this.abort)
				// [SKYCODE] Остановку запросили сами (abortTask: закрыли вкладку, «+», отмена): поток падает
				// раньше, чем abortTask выставит taskState.abort, и без этой проверки задача считала это
				// сбоем сети и переоткрывала себя из истории поверх новой. Сигнал выставляется синхронно.
				if (!this.taskState.abandoned && !this.abortController.signal.aborted) {
					this.taskState.toolDiagnostics.record("provider", "stream-failed", {
						request: this.taskState.apiRequestCount,
						mistakes: this.taskState.consecutiveMistakeCount,
					})
					const skycodeError = SkycodeError.transform(error, this.api.getModel().id)
					Logger.error("[Task] API stream failed:", skycodeError.message)
					const errorMessage = skycodeError.serialize()
					// Auto-retry for streaming failures (always enabled)
					if (this.taskState.autoRetryAttempts < 3) {
						this.taskState.autoRetryAttempts++

						// Calculate exponential backoff for streaming failures: 2s, 4s, 8s
						const delay = 2000 * 2 ** (this.taskState.autoRetryAttempts - 1)

						// API Request component is updated to show error message, we then display retry information underneath that...
						await this.say(
							"error_retry",
							JSON.stringify({
								attempt: this.taskState.autoRetryAttempts,
								maxAttempts: 3,
								delaySeconds: delay / 1000,
								errorMessage,
							}),
						)

						// Wait with exponential backoff before auto-resuming
						setTimeoutPromise(delay).then(async () => {
							// Programmatically click the resume button on the new task instance
							if (this.controller.activeTask) {
								// Pass retry state to the new task instance
								this.controller.activeTask.taskState.autoRetryAttempts = this.taskState.autoRetryAttempts
								await this.controller.activeTask.handleWebviewAskResponse("yesButtonClicked", "", [])
							}
						})
					} else if (this.taskState.autoRetryAttempts >= 3) {
						// Show error_retry with failed flag to indicate all retries exhausted
						await this.say(
							"error_retry",
							JSON.stringify({
								attempt: 3,
								maxAttempts: 3,
								delaySeconds: 0,
								failed: true, // Special flag to indicate retries exhausted
								errorMessage,
							}),
						)
						// Clear large context after exhausting retries to prevent context overflow
						await this.clearLargeSessionContext()
					}

					// needs to happen after the say, otherwise the say would fail
					this.abortTask() // if the stream failed, there's various states the task could be in (i.e. could have streamed some tools the user may have executed), so we just resort to replicating a cancel task

					await abortStream("streaming_failed", errorMessage)
					await this.reinitExistingTaskFromId(this.taskId)
				} else if (!this.taskState.abandoned) {
					// [SKYCODE] Остановка по нашему запросу: делаем то же, что обычная отмена внутри цикла —
					// закрываем частичное сообщение («Думает») и сохраняем переписку, но без перезапуска.
					// Иначе в истории оставалось незакрытое «Думает», и восстановленная задача крутила его вечно.
					await abortStream("user_cancelled")
				}
			} finally {
				this.taskState.isStreaming = false
			}

			// Finalize any remaining tool calls at the end of the stream

			// OpenRouter/Skycode may not return token usage as part of the stream (since it may abort early), so we fetch after the stream is finished
			// (updateApiReq below will update the api_req_started message with the usage details. we do this async so it updates the api_req_started message in the background)
			if (!didReceiveUsageChunk) {
				this.api.getApiStreamUsage?.().then(async (apiStreamUsage) => {
					if (apiStreamUsage) {
						taskMetrics.inputTokens += apiStreamUsage.inputTokens
						taskMetrics.outputTokens += apiStreamUsage.outputTokens
						taskMetrics.cacheWriteTokens += apiStreamUsage.cacheWriteTokens ?? 0
						taskMetrics.cacheReadTokens += apiStreamUsage.cacheReadTokens ?? 0
						taskMetrics.totalCost = apiStreamUsage.totalCost ?? taskMetrics.totalCost
					}
				})
			}

			// Update the api_req_started message with final usage and cost details
			await updateApiReqMsg({
				messageStateHandler: this.messageStateHandler,
				lastApiReqIndex,
				inputTokens: taskMetrics.inputTokens,
				outputTokens: taskMetrics.outputTokens,
				cacheWriteTokens: taskMetrics.cacheWriteTokens,
				cacheReadTokens: taskMetrics.cacheReadTokens,
				api: this.api,
				totalCost: taskMetrics.totalCost,
			})
			await this.messageStateHandler.saveSkycodeMessagesAndUpdateHistory()
			await this.postStateToWebview()

			// [SKYCODE] Запрос закончен — применяем отложенную подмену обработчика (смена режима во время стрима)
			if (this.pendingApi) {
				this.api = this.pendingApi
				this.pendingApi = undefined
			}

			// need to call here in case the stream was aborted
			if (this.taskState.abort) {
				throw new Error("Skycode instance aborted")
			}

			// Stored the assistant API response immediately after the stream finishes in the same turn
			const assistantHasContent = assistantMessage.length > 0 || this.useNativeToolCalls
			if (assistantHasContent) {
				const { reasonsHandler } = this.streamHandler.getHandlers()
				const redactedThinkingContent = reasonsHandler.getRedactedThinking()

				const requestId = this.streamHandler.requestId

				// Build content array with thinking blocks, text (if any), and tool use blocks
				const assistantContent: Array<SkycodeAssistantContent> = [
					// This is critical for maintaining the model's reasoning flow and conversation integrity.
					// "When providing thinking blocks, the entire sequence of consecutive thinking blocks must match the outputs generated by the model during the original request; you cannot rearrange or modify the sequence of these blocks." The signature_delta is used to verify that the thinking was generated by Claude, and the thinking blocks will be ignored if it's incorrect or missing.
					// https://docs.claude.com/en/docs/build-with-claude/extended-thinking#preserving-thinking-blocks
					...redactedThinkingContent,
				]
				// Add thinking block from the reasoning handler if available
				const thinkingBlock = reasonsHandler.getCurrentReasoning()
				if (thinkingBlock) {
					assistantContent.push({ ...thinkingBlock })
				}

				// Only add text block if there's actual text (not just tool XML)
				const hasAssistantText = assistantTextOnly.trim().length > 0
				if (hasAssistantText) {
					assistantContent.push({
						type: "text",
						text: assistantTextOnly,
						// reasoning_details only exists for skycode/openrouter providers
						reasoning_details: thinkingBlock?.summary as any[],
						signature: assistantTextSignature,
						call_id: assistantMessageId,
					})
				}

				// Get finalized tool use blocks from the handler
				// [SKYCODE] Ответ оборван из-за зацикливания: недописанные нативные вызовы в историю не кладём
				const toolUseBlocks = loopDetected
					? []
					: toolUseHandler.getAllFinalizedToolUses(
							// NOTE: If there is no assistant text but there is a thinking block, we attach the summary to the tool use blocks
							// for providers that required reasoning traces included with assistant content.
							hasAssistantText ? undefined : thinkingBlock?.summary,
						)
				// Append tool use blocks if any exist
				if (toolUseBlocks.length > 0) {
					assistantContent.push(...toolUseBlocks)
				}

				// Append the assistant's content to the API conversation history only if there's content
				if (assistantContent.length > 0) {
					await this.messageStateHandler.addToApiConversationHistory({
						role: "assistant",
						content: assistantContent,
						modelInfo,
						id: requestId,
						metrics: {
							tokens: {
								prompt: taskMetrics.inputTokens,
								completion: taskMetrics.outputTokens,
								cached: (taskMetrics.cacheWriteTokens ?? 0) + (taskMetrics.cacheReadTokens ?? 0),
							},
							cost: taskMetrics.totalCost,
						},
					})
				}
			}

			this.taskState.didCompleteReadingStream = true

			// set any blocks to be complete to allow presentAssistantMessage to finish and set userMessageContentReady to true
			// (could be a text block that had no subsequent tool uses, or a text block at the very end, or an invalid tool use, etc. whatever the case, presentAssistantMessage relies on these blocks either to be completed or the user to reject a block in order to proceed and eventually set userMessageContentReady to true)
			// [SKYCODE] Ответ оборван зацикливанием: недописанные вызовы инструментов (XML и нативные) НЕ исполняем —
			// полузаписанный write_to_file/replace_in_file обрезал бы файл. Текстовые блоки сохраняем.
			let droppedUnfinishedTools = false
			// [SKYCODE] То же при обрыве ответа по лимиту длины: вызов, записывающий файл или запускающий команду,
			// не дописан (нет закрывающего тега параметра) — не исполняем и просим модель разбить работу на части
			const truncatedTools = loopDetected
				? []
				: this.taskState.assistantMessageContent.filter(
						(block) =>
							block.type === "tool_use" &&
							block.partial &&
							isTruncatedToolCall(block.name, block.params, assistantMessage),
					)
			if (loopDetected || truncatedTools.length > 0) {
				const before = this.taskState.assistantMessageContent
				const kept = before.filter(
					(block) => !(block.type === "tool_use" && block.partial && (loopDetected || truncatedTools.includes(block))),
				)
				droppedUnfinishedTools =
					kept.length !== before.length || (loopDetected && toolUseHandler.getPartialToolUsesAsContent().length > 0)
				this.taskState.assistantMessageContent = kept
				if (truncatedTools.length > 0) {
					const names = truncatedTools.map((block) => (block.type === "tool_use" ? block.name : ""))
					const finish = streamObservation?.finish ?? "unavailable"
					const output = streamObservation?.context?.completionTokens ?? (didReceiveUsageChunk ? taskMetrics.outputTokens : "unavailable")
					this.taskState.lastTruncatedToolFailure = {
						request: this.taskState.apiRequestCount,
						detail: t("task.truncatedToolFailure", { tools: names.join(", "), finish, output }),
					}
					Logger.warn(`[Task ${this.taskId}] Response was cut off inside ${names.join(", ")}; not executing; request=${this.taskState.apiRequestCount} finish_reason=${finish} outputTokens=${output} configuredMaxOutput=${configuredMaxOutput ?? "unavailable"} rawTextChars=${streamObservation?.rawText ?? "unavailable"} emittedTextChars=${streamObservation?.text ?? "unavailable"}`)
					this.taskState.userMessageContent.push({ type: "text", text: truncatedToolNote(names) })
				}
				if (droppedUnfinishedTools) {
					if (this.diffViewProvider.isEditing) {
						await this.diffViewProvider.revertChanges()
					}
					// Never turn an unfinished tool preview into a successful action card.
					await this.discardInterruptedToolPreviews(lastApiReqIndex)
					const lastUiMessage = this.messageStateHandler.getSkycodeMessages().at(-1)
					if (lastUiMessage?.partial) {
						lastUiMessage.partial = false
						await this.messageStateHandler.saveSkycodeMessagesAndUpdateHistory()
					}
					await this.postStateToWebview()
				}
			}
			if (streamObservation?.requestId) {
				const request = this.taskState.apiRequestCount
				const invalidNative = this.taskState.toolDiagnostics.snapshot().some(event =>
					event.text.includes("stage=native-parse ") && new RegExp(`(?:^| )request=${request}(?: |$)`).test(event.text),
				)
				recordLlmProtocolResult(streamObservation.requestId, request, truncatedTools.length > 0, invalidNative)
			}
			const partialBlocks = this.taskState.assistantMessageContent.filter((block) => block.partial)
			partialBlocks.forEach((block) => {
				block.partial = false
			})
			if (!loopDetected) {
				// in case there are native tool calls pending
				const partialToolBlocks = toolUseHandler
					.getPartialToolUsesAsContent()
					?.map((block) => ({ ...block, partial: false }))
				this.processNativeToolCalls(assistantTextOnly, partialToolBlocks)
			}

			if (partialBlocks.length > 0 || droppedUnfinishedTools) {
				await this.presentAssistantMessage() // if there is content to update then it will complete and update this.userMessageContentReady to true, which we pwaitfor before making the next request. all this is really doing is presenting the last partial message that we just set to complete
			}

			// now add to apiconversationhistory
			// need to save assistant responses to file before proceeding to tool use since user can exit at any moment and we wouldn't be able to save the assistant's response
			let didEndLoop = false
			if (assistantHasContent) {
				await pWaitFor(() => this.taskState.userMessageContentReady)

				// if the model did not tool use, then we need to tell it to either use a tool or attempt_completion
				const didToolUse = this.taskState.assistantMessageContent.some((block) => block.type === "tool_use")

				if (didToolUse) {
					this.taskState.nudgedIntentionOnly = false
				}
				if (!didToolUse) {
					// Workflow step: text-only response means step is complete — exit immediately
					if (this.taskState.isWorkflowStep) {
						this.taskState.stepCompleted = true
						return true
					}

					// [SKYCODE] Текстовый ответ без инструмента — ответ пользователю: ждём его сообщения
					const stoppedForLoop = this.taskState.userMessageContent.some(
						(block) =>
							block.type === "text" &&
							(block.text === REPETITION_LOOP_NOTE || block.text.startsWith(TRUNCATED_TOOL_NOTE_PREFIX)),
					)
					if (stoppedForLoop) {
						// Ответ оборван из-за зацикливания — подсказка уже добавлена, повторяем запрос с ней
						this.taskState.consecutiveMistakeCount++
						this.taskState.toolDiagnostics.record("recovery", loopDetected ? "repetition-stop" : "truncated-xml", {
							request: this.taskState.apiRequestCount,
							mistakes: this.taskState.consecutiveMistakeCount,
						})
					} else if (
						!shouldCompact &&
						isTextOnlyAnswer(assistantTextOnly) &&
						// [SKYCODE] «Начну с чтения…» без вызова — подсказка продолжить, но не два раза подряд
						(this.taskState.nudgedIntentionOnly || !isIntentionOnly(assistantTextOnly))
					) {
						this.taskState.nudgedIntentionOnly = false
						// (на запрос сжатия контекста текстовый ответ ответом не считаем: нужен вызов summarize_task)
						const reply = await this.waitForReplyAfterTextAnswer()
						if (!reply) {
							return true
						}
						this.taskState.userMessageContent = reply
						this.taskState.consecutiveMistakeCount = 0
					} else {
						this.taskState.nudgedIntentionOnly = isTextOnlyAnswer(assistantTextOnly)
						// normal request where tool use is required
						this.taskState.userMessageContent.push({
							type: "text",
							text: formatResponse.noToolsUsed(this.useNativeToolCalls),
						})
						this.taskState.consecutiveMistakeCount++
						this.taskState.toolDiagnostics.record("recovery", "no-tool", {
							request: this.taskState.apiRequestCount,
							mistakes: this.taskState.consecutiveMistakeCount,
						})
					}
				}

				// Reset auto-retry counter for each new API request
				this.taskState.autoRetryAttempts = 0

				// Check for pending user message from interruptAndSend
				let nextUserContent = this.taskState.userMessageContent
				if (this.taskState.pendingUserMessage) {
					const pending = this.taskState.pendingUserMessage
					this.taskState.pendingUserMessage = undefined

					// Show user message in UI
					await this.say("user_feedback", pending.text, pending.images, pending.files)

					// Use pending message instead
					nextUserContent = [{ type: "text", text: `<feedback>\n${pending.text}\n</feedback>` }]
					this.taskState.consecutiveMistakeCount = 0
				}

				// Workflow step completed (e.g. via attempt_completion) — stop recursion
				if (this.taskState.isWorkflowStep && this.taskState.stepCompleted) {
					didEndLoop = true
				} else {
					const recDidEndLoop = await this.recursivelyMakeSkycodeRequests(nextUserContent)
					didEndLoop = recDidEndLoop
				}
			} else {
				const reqId = this.getApiRequestIdSafe()

				const retry = planEmptyResponseRetry(this.taskState.autoRetryAttempts)
				const baseErrorMessage = retry.failed
					? `${EMPTY_RESPONSE_MESSAGE_PREFIX} after ${retry.maxAttempts} attempts. Retry the request or try another model.`
					: `${EMPTY_RESPONSE_MESSAGE_PREFIX}.`
				const errorText = reqId ? `${baseErrorMessage} (Request ID: ${reqId})` : baseErrorMessage
				await this.messageStateHandler.addToApiConversationHistory({
					role: "assistant",
					content: [
						{
							type: "text",
							text: "Failure: I did not provide a response.",
						},
					],
					modelInfo,
					id: this.streamHandler.requestId,
					metrics: {
						tokens: {
							prompt: taskMetrics.inputTokens,
							completion: taskMetrics.outputTokens,
							cached: (taskMetrics.cacheWriteTokens ?? 0) + (taskMetrics.cacheReadTokens ?? 0),
						},
						cost: taskMetrics.totalCost,
					},
				})

				let response: SkycodeAskResponse

				// Keep diagnostic retry events, but only a terminal failure requires user intervention.
				await this.say("error_retry", JSON.stringify({ ...retry, errorMessage: errorText }))
				if (!retry.failed) {
					this.taskState.autoRetryAttempts++
					response = "yesButtonClicked"
					await setTimeoutPromise(retry.delaySeconds * 1000)
				} else {
					// Clear large context to prevent context overflow
					await this.clearLargeSessionContext()
					const askResult = await this.ask("api_req_failed", errorText)
					response = askResult.response
					// Reset retry counter if user chooses to manually retry
					if (response === "yesButtonClicked") {
						this.taskState.autoRetryAttempts = 0
					}
				}

				if (response === "yesButtonClicked") {
					// Signal the loop to continue (i.e., do not end), so it will attempt again
					return false
				}

				// Returns early to avoid retry since user dismissed
				return true
			}

			return didEndLoop // will always be false for now
		} catch (_error) {
			// this should never happen since the only thing that can throw an error is the attemptApiRequest, which is wrapped in a try catch that sends an ask where if noButtonClicked, will clear current task and destroy this instance. However to avoid unhandled promise rejection, we will end this loop which will end execution of this instance (see startTask)
			return true // needs to be true so parent loop knows to end task
		}
	}

	async loadContext(
		userContent: SkycodeContent[],
		includeFileDetails: boolean = false,
		useCompactPrompt = false,
	): Promise<[SkycodeContent[], string, boolean]> {
		let needsSkycoderulesFileCheck = false

		// Pre-fetch necessary data to avoid redundant calls within loops
		const ulid = this.ulid
		const focusChainSettings = this.stateManager.getGlobalSettingsKey("focusChainSettings")
		const useNativeToolCalls = this.stateManager.getGlobalStateKey("nativeToolCallEnabled")
		const providerInfo = this.getCurrentProviderInfo()
		const cwd = this.cwd
		const { localWorkflowToggles, globalWorkflowToggles } = await refreshWorkflowToggles(this.controller, cwd)

		const hasUserContentTag = (text: string): boolean => {
			return USER_CONTENT_TAGS.some((tag) => text.includes(tag))
		}

		const parseTextBlock = async (text: string): Promise<string> => {
			const parsedText = await parseMentions(
				text,
				cwd,
				this.urlContentFetcher,
				this.fileContextTracker,
				this.workspaceManager,
			)

			const { processedText, needsSkycoderulesFileCheck: needsCheck } = await parseSlashCommands(
				parsedText,
				localWorkflowToggles,
				globalWorkflowToggles,
				ulid,
				focusChainSettings,
				useNativeToolCalls,
				providerInfo,
			)

			if (needsCheck) {
				needsSkycoderulesFileCheck = true
			}

			return processedText
		}

		const processTextContent = async (block: SkycodeTextContentBlock): Promise<SkycodeTextContentBlock> => {
			if (block.type !== "text" || !hasUserContentTag(block.text)) {
				return block
			}

			const processedText = await parseTextBlock(block.text)
			return { ...block, text: processedText }
		}

		const processContentBlock = async (block: SkycodeContent): Promise<SkycodeContent> => {
			if (block.type === "text") {
				return processTextContent(block)
			}

			if (block.type === "tool_result") {
				if (!block.content) {
					return block
				}

				// Handle string content
				if (typeof block.content === "string") {
					const processed = await processTextContent({ type: "text", text: block.content })
					// Creates NEW object and turns the string content as array
					return { ...block, content: [processed] }
				}

				// Handle array content
				if (Array.isArray(block.content)) {
					const processedContent = await Promise.all(
						block.content.map(async (contentBlock) => {
							return contentBlock.type === "text" ? processTextContent(contentBlock) : contentBlock
						}),
					)

					return { ...block, content: processedContent }
				}
			}

			return block
		}

		// Process all content and environment details in parallel
		// NOTE: (Ara) This is a temporary solution to dynamically load context mentions from tool results. It checks for the presence of tags that indicate that the tool was rejected and feedback was provided (see formatToolDeniedFeedback, attemptCompletion, executeCommand, and consecutiveMistakeCount >= 3) or "<answer>" (see askFollowupQuestion), we place all user generated content in these tags so they can effectively be used as markers for when we should parse mentions). However if we allow multiple tools responses in the future, we will need to parse mentions specifically within the user content tags.
		// (Note: this caused the @/ import alias bug where file contents were being parsed as well, since v2 converted tool results to text blocks)
		const [processedUserContent, environmentDetails] = await Promise.all([
			Promise.all(userContent.map(processContentBlock)),
			this.getEnvironmentDetails(includeFileDetails, hasNewUserWords(userContent)),
		])

		// Check skycoderulesData if needed
		const skycoderulesError = needsSkycoderulesFileCheck
			? await ensureLocalSkycodeDirExists(this.cwd, GlobalFileNames.skycodeRules)
			: false

		// Add focus chain instructions if needed
		if (!useCompactPrompt && this.FocusChainManager?.shouldIncludeFocusChainInstructions()) {
			const focusChainInstructions = this.FocusChainManager.generateFocusChainInstructions()
			if (focusChainInstructions.trim()) {
				processedUserContent.push({
					type: "text",
					text: focusChainInstructions,
				})

				this.taskState.apiRequestsSinceLastTodoUpdate = 0
				this.taskState.todoListWasUpdatedByUser = false
			}
		}

		return [processedUserContent, environmentDetails, skycoderulesError]
	}

	/**
	 * [SKYCODE] После текстового ответа без инструмента ждём сообщения пользователя так же,
	 * как после attempt_completion. undefined — пользователь ничего не написал (цикл завершается).
	 */
	private async waitForReplyAfterTextAnswer(): Promise<TaskState["userMessageContent"] | undefined> {
		const { text, images, files } = await this.ask("completion_result", "", false)
		const hasContent = !!text?.trim() || !!images?.length || !!files?.length
		if (!hasContent || this.taskState.abort) {
			return undefined
		}
		// Ответ пользователя — новый ход: бюджет и память повторов начинаются заново
		this.taskState.turnToolCallCount = 0
		this.taskState.consecutiveReadOnlyToolCalls = 0
		this.taskState.recentToolCallSignatures = []
		const feedbackTs = await this.say("user_feedback", text ?? "", images, files)
		if (feedbackTs) {
			try {
				await getDiffSystem().startCheckpoint(`Feedback: ${text?.substring(0, 50)}...`, feedbackTs, this.taskId)
			} catch (error) {
				Logger.error("[Task] Failed to start checkpoint for feedback:", error)
			}
		}
		const content: TaskState["userMessageContent"] = [{ type: "text", text: `<feedback>\n${text ?? ""}\n</feedback>` }]
		if (files?.length) {
			const fileContentString = await processFilesIntoText(files)
			if (fileContentString) {
				content.push({ type: "text", text: fileContentString })
			}
		}
		if (images?.length) {
			content.push(...formatResponse.imageBlocks(images))
		}
		return content
	}

	processNativeToolCalls(assistantTextOnly: string, toolBlocks: ToolUse[]) {
		if (!toolBlocks?.length) {
			return
		}
		// For native tool calls, mark all pending tool uses as complete
		const prevLength = this.taskState.assistantMessageContent.length

		// Get finalized tool uses and mark them as complete
		const textContent = assistantTextOnly.trim()
		const textBlocks: AssistantMessageContent[] = textContent ? [{ type: "text", content: textContent, partial: false }] : []

		this.taskState.assistantMessageContent = [...textBlocks, ...toolBlocks]

		// Reset index to the first tool block position so they can be executed
		// This fixes the issue where tools remain unexecuted because the index
		// advanced past them or was out of bounds during streaming
		if (toolBlocks.length > 0) {
			this.taskState.currentStreamingContentIndex = textBlocks.length
			this.taskState.userMessageContentReady = false
		} else if (this.taskState.assistantMessageContent.length > prevLength) {
			this.taskState.userMessageContentReady = false
		}
	}

	async getEnvironmentDetails(includeFileDetails: boolean = false, hasUserWords: boolean = false) {
		let backgroundCommandSummary: string | undefined
		if (this.commandExecutor.hasActiveBackgroundCommand()) {
			try {
				backgroundCommandSummary = await this.commandExecutor.checkBackgroundCommand()
			} catch {
				// non-fatal
			}
		}

		return buildEnvironmentDetails(
			{
				cwd: this.cwd,
				taskId: this.taskId,
				taskState: this.taskState,
				stateManager: this.stateManager,
				getMode: () => this.getMode(),
				terminalManager: this.terminalManager,
				skycodeIgnoreController: this.skycodeIgnoreController,
				fileContextTracker: this.fileContextTracker,
				workspaceManager: this.workspaceManager,
				messageStateHandler: this.messageStateHandler,
				api: this.api,
				backgroundCommandSummary,
				criticalRulesReminder: this.criticalRulesReminder,
				memoryReminder:
					hasUserWords && this.stateManager.getGlobalSettingsKey("memoryEnabled") ? MEMORY_REMINDER : undefined,
				contextLedger: this.buildContextLedger(),
			},
			includeFileDetails,
		)
	}
}

/** [SKYCODE] Подрезка контекста моделью (этап 3): одна строка в конце системного промпта */
const CONTEXT_RELEASE_INSTRUCTIONS = `## CONTEXT
Large tool results start with a [ctx:rN] label. When you no longer need such a block (or the user asks to free context), add release="rN: one-line note of what to remember" to your next tool call; several blocks go in one release, separated by ";" (release="r1: note; r2: note"). The block is replaced with your note before your next step, and a "Context · freed" row in the chat shows it. Never release what you still need to edit or quote exactly.`

/**
 * [SKYCODE] Есть ли в этом сообщении новые слова пользователя: задача, ответ на вопрос, отзыв
 * или продолжение задачи. Результаты инструментов сюда не относятся.
 */
function hasNewUserWords(userContent: SkycodeContent[]): boolean {
	return userContent.some(
		(block) => block.type === "text" && /<(task|feedback|answer|user_message)>/.test((block as { text?: string }).text ?? ""),
	)
}

/**
 * [SKYCODE] Обрезает повтор критичных правил. Повтор уходит в КАЖДОЕ сообщение, поэтому размер
 * ограничен: у пользователя может быть десяток файлов правил на десятки килобайт, и если пометить
 * критичными много, каждый запрос раздуется. Режем по границе строки, чтобы не обрывать на полуслове.
 */
const CRITICAL_RULES_MAX_CHARS = 1500

function truncateCriticalRules(content?: string): string | undefined {
	const trimmed = content?.trim()
	if (!trimmed) {
		return undefined
	}
	if (trimmed.length <= CRITICAL_RULES_MAX_CHARS) {
		return trimmed
	}
	const head = trimmed.slice(0, CRITICAL_RULES_MAX_CHARS)
	const lastBreak = head.lastIndexOf("\n")
	const cut = lastBreak > CRITICAL_RULES_MAX_CHARS / 2 ? head.slice(0, lastBreak) : head
	return `${cut.trimEnd()}\n…`
}
