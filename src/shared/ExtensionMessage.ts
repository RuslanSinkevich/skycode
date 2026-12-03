// type that represents json data that is sent from extension to webview, called ExtensionMessage and has 'type' enum which can be 'plusButtonClicked' or 'settingsButtonClicked' or 'hello'

import { WorkspaceRoot } from "@shared/multi-root/types"
import type { Environment } from "../config"
import { AutoApprovalSettings } from "./AutoApprovalSettings"
import { ApiConfiguration } from "./api"
import { BrowserSettings } from "./BrowserSettings"
import { SkycodeFeatureSetting } from "./SkycodeFeatureSetting"
import { IndexingConfig, IndexingProgress } from "./IndexingTypes"
import { SkycodeRulesToggles } from "./skycode-rules"
import { DictationSettings } from "./DictationSettings"
import { FocusChainSettings } from "./FocusChainSettings"
import { HistoryItem } from "./HistoryItem"
import { McpDisplayMode } from "./McpDisplayMode"
import { SkycodeMessageModelInfo } from "./messages"
import { Mode, OpenaiReasoningEffort } from "./storage/types"
// webview will hold state
export interface ExtensionMessage {
	type: "grpc_response" // New type for gRPC responses
	grpc_response?: GrpcResponse
}

export type GrpcResponse = {
	message?: any // JSON serialized protobuf message
	request_id: string // Same ID as the request
	error?: string // Optional error message
	is_streaming?: boolean // Whether this is part of a streaming response
	sequence_number?: number // For ordering chunks in streaming responses
}

export type Platform = "aix" | "darwin" | "freebsd" | "linux" | "openbsd" | "sunos" | "win32" | "unknown"

export const DEFAULT_PLATFORM = "unknown"

export const COMMAND_CANCEL_TOKEN = "__skycode_command_cancel__"

/**
 * Info about pending change for webview display
 */
export interface PendingChangeInfo {
	id: string
	fileName: string
	fsPath: string
	addedCount: number
	removedCount: number
}

export interface ExtensionState {
	apiConfiguration?: ApiConfiguration
	autoApprovalSettings: AutoApprovalSettings
	browserSettings: BrowserSettings
	remoteBrowserHost?: string
	preferredLanguage?: string
	alwaysThinkInPreferredLanguage?: boolean
	openaiReasoningEffort?: OpenaiReasoningEffort
	mode: Mode
	skycodeMessages: SkycodeMessage[]
	/** ID текущей сессии (для подписки через SessionService) */
	currentSessionId?: string
	/** [SKYCODE] Открытые вкладки (сессии) со статусами; сообщения (skycodeMessages) — только активной */
	tabs: TabInfo[]
	/** ID активной вкладки (= currentSessionId) */
	activeTabId?: string
	/** [SKYCODE] Окно контекста модели активной задачи (токены), для кольца контекста */
	contextWindowTokens?: number
	/** [SKYCODE] Порог автосжатия активной задачи в токенах (единый источник — getAutoCompactThresholdTokens) */
	autoCompactThresholdTokens?: number
	/** [SKYCODE] Оценка структуры контекста активной задачи по категориям (токены, масштабированы к реальному итогу) */
	contextBreakdown?: { category: string; tokens: number }[]
	currentTaskItem?: HistoryItem
	currentFocusChainChecklist?: string | null
	mcpDisplayMode: McpDisplayMode
	planActSeparateModelsSetting: boolean
	platform: Platform
	environment?: Environment
	taskHistory: HistoryItem[]
	shellIntegrationTimeout: number
	terminalReuseEnabled?: boolean
	terminalOutputLineLimit: number
	maxConsecutiveMistakes: number
	defaultTerminalProfile?: string
	vscodeTerminalExecutionMode: string
	backgroundCommandRunning?: boolean
	backgroundCommandTaskId?: string
	lastCompletedCommandTs?: number
	version: string
	globalSkycodeRulesToggles: SkycodeRulesToggles
	localSkycodeRulesToggles: SkycodeRulesToggles
	localWorkflowToggles: SkycodeRulesToggles
	globalWorkflowToggles: SkycodeRulesToggles
	localCursorRulesToggles: SkycodeRulesToggles
	localWindsurfRulesToggles: SkycodeRulesToggles
	localAgentsRulesToggles: SkycodeRulesToggles
	mcpResponsesCollapsed?: boolean
	strictPlanModeEnabled?: boolean
	yoloModeToggled?: boolean
	useAutoCondense?: boolean
	memoryEnabled?: boolean
	contextTrim?: "auto" | "rules" | "off"
	/** [SKYCODE] Что делает команда, ждущая разрешения (параметр explanation у execute_command) */
	pendingCommandExplanation?: { command: string; text: string }
	/** [SKYCODE] Папка проекта задачи активной вкладки и первая папка окна VS Code */
	snapshotRevision?: number
	taskCwd?: string
	workspaceCwd?: string
	skycodeWebToolsEnabled?: SkycodeFeatureSetting
	focusChainSettings: FocusChainSettings
	dictationSettings: DictationSettings
	customPrompt?: string
	autoCondenseThreshold?: number
	favoritedModelIds: string[]
	// NEW: Add workspace information
	workspaceRoots: WorkspaceRoot[]
	primaryRootIndex: number
	isMultiRootWorkspace: boolean
	multiRootSetting: SkycodeFeatureSetting
	hooksEnabled?: boolean
	skillsEnabled?: boolean
	globalSkillsToggles?: Record<string, boolean>
	localSkillsToggles?: Record<string, boolean>
	nativeToolCallSetting?: boolean
	enableParallelToolCalling?: boolean
	// Skycode AI: Lightweight mode for weak models
	lightweightMode?: boolean
	// Skycode AI: Active prompt profile info (computed, read-only in UI)
	promptProfile?: { variant: string; tier: string; maxToolCalls: number; maxReadOnly: number; compactEvery: number }
	// Skycode AI: Edit tools settings
	validateSyntaxBeforeApply?: boolean
	blockOnSyntaxErrors?: boolean
	backgroundEditEnabled?: boolean
	// Skycode AI: Codebase indexing
	indexingConfig?: IndexingConfig
	indexingProgress?: IndexingProgress
	/** User dismissed the first-run indexing opt-in banner */
	indexingPromptDismissed?: boolean
	// Skycode AI: Pending changes for inline diffs
	pendingChanges?: PendingChangeInfo[]
	openAiCodexIsAuthenticated?: boolean
	// Multi-step workflow
	activeWorkflowName?: string
	// Session Budget
	sessionBudgetMode?: "auto" | "strong" | "medium" | "weak" | "custom"
	customMaxToolCallsPerTurn?: number
	customMaxConsecutiveReadOnlyTools?: number
	customForceCompactAfterSteps?: number
}

export interface SkycodeMessage {
	ts: number
	type: "ask" | "say"
	ask?: SkycodeAsk
	say?: SkycodeSay
	text?: string
	reasoning?: string
	images?: string[]
	files?: string[]
	partial?: boolean
	commandCompleted?: boolean
	lastCheckpointHash?: string
	isCheckpointCheckedOut?: boolean
	isOperationOutsideWorkspace?: boolean
	conversationHistoryIndex?: number
	conversationHistoryDeletedRange?: [number, number] // for when conversation history is truncated for API requests
	modelInfo?: SkycodeMessageModelInfo
}

export type TabStatus = "running" | "awaiting" | "done" | "queued" | "stopped" | "idle"

export interface TabInfo {
	/** ID сессии */
	id: string
	/** ID задачи ("" у пустой вкладки) */
	taskId: string
	title: string
	status: TabStatus
	ts: number
}

export type SkycodeAsk =
	| "followup"
	| "plan_mode_respond"
	| "act_mode_respond"
	| "command"
	| "command_output"
	| "completion_result"
	| "tool"
	| "api_req_failed"
	| "resume_task"
	| "resume_completed_task"
	| "mistake_limit_reached"
	| "browser_action_launch"
	| "use_mcp_server"
	| "new_task"
	| "condense"
	| "summarize_task"
	| "report_bug"

export type SkycodeSay =
	| "task"
	| "error"
	| "error_retry"
	| "api_req_started"
	| "api_req_finished"
	| "text"
	| "reasoning"
	| "completion_result"
	| "user_feedback"
	| "user_feedback_diff"
	| "api_req_retried"
	| "command"
	| "command_output"
	| "tool"
	| "shell_integration_warning"
	| "shell_integration_warning_with_suggestion"
	| "browser_action_launch"
	| "browser_action"
	| "browser_action_result"
	| "mcp_server_request_started"
	| "mcp_server_response"
	| "mcp_notification"
	| "use_mcp_server"
	| "diff_error"
	| "deleted_api_reqs"
	| "skycodeignore_error"
	| "command_permission_denied"
	| "checkpoint_created"
	| "load_mcp_documentation"
	| "generate_explanation"
	| "info" // Added for general informational messages like retry status
	| "task_progress"
	| "hook_status"
	| "hook_output_stream"
	| "conditional_rules_applied"
	| "workflow_step_start"
	| "visual"
	| "chart"
	| "memory" // [SKYCODE] служебная строка памяти: JSON MemorySayPayload
	| "context_trim" // [SKYCODE] служебная строка подрезки контекста: JSON ContextTrimSayPayload

export interface SkycodeSayTool {
	tool:
		| "editedExistingFile"
		| "newFileCreated"
		| "fileDeleted"
		| "readFile"
		| "readDiagnostics"
		| "listFilesTopLevel"
		| "listFilesRecursive"
		| "listCodeDefinitionNames"
		| "searchFiles"
		| "glob"
		| "webFetch"
		| "webSearch"
		| "summarizeTask"
		| "useSkill"
		| "command"
		| "check_background_command"
	path?: string
	diff?: string
	content?: string
	regex?: string
	filePattern?: string
	/** Background command id shown by the check_background_command row */
	id?: string
	operationIsLocatedInWorkspace?: boolean
	/** Starting line numbers in the original file where each SEARCH block matched */
	startLineNumbers?: number[]
	/** Hunk ID in DiffStore — used to resolve current line after subsequent edits */
	hunkId?: string
}

export interface SkycodeSayHook {
	hookName: string // Name of the hook (e.g., "PreToolUse", "PostToolUse")
	toolName?: string // Tool name if applicable (for PreToolUse/PostToolUse)
	status: "running" | "completed" | "failed" | "cancelled" // Execution status
	exitCode?: number // Exit code when completed
	hasJsonResponse?: boolean // Whether a JSON response was parsed
	// Pending tool information (only present during PreToolUse "running" status)
	pendingToolInfo?: {
		tool: string // Tool name (e.g., "write_to_file", "execute_command")
		path?: string // File path for file operations
		command?: string // Command for execute_command
		content?: string // Content preview (first 200 chars)
		diff?: string // Diff preview (first 200 chars)
		regex?: string // Regex pattern for search_files
		url?: string // URL for web_fetch or browser_action
		mcpTool?: string // MCP tool name
		mcpServer?: string // MCP server name
		resourceUri?: string // MCP resource URI
	}
	// Structured error information (only present when status is "failed")
	error?: {
		type: "timeout" | "validation" | "execution" | "cancellation" // Type of error
		message: string // User-friendly error message
		details?: string // Technical details for expansion
		scriptPath?: string // Path to the hook script
	}
}

export type HookOutputStreamMeta = {
	/** Which hook configuration the script originated from (global vs workspace). */
	source: "global" | "workspace"
	/** Full path to the hook script that emitted the output. */
	scriptPath: string
}

// must keep in sync with system prompt
export const browserActions = ["launch", "click", "type", "scroll_down", "scroll_up", "close"] as const
export type BrowserAction = (typeof browserActions)[number]

export interface SkycodeSayBrowserAction {
	action: BrowserAction
	coordinate?: string
	text?: string
}

export interface SkycodeSayGenerateExplanation {
	title: string
	fromRef: string
	toRef: string
	status: "generating" | "complete" | "error"
	error?: string
}

export type BrowserActionResult = {
	screenshot?: string
	logs?: string
	currentUrl?: string
	currentMousePosition?: string
}

export interface SkycodeAskUseMcpServer {
	serverName: string
	type: "use_mcp_tool" | "access_mcp_resource"
	toolName?: string
	arguments?: string
	uri?: string
}

export interface SkycodePlanModeResponse {
	response: string
	options?: string[]
	selected?: string
}

export interface SkycodeAskQuestion {
	question: string
	options?: string[]
	selected?: string
}

export interface SkycodeAskNewTask {
	context: string
}

export interface SkycodeApiReqInfo {
	request?: string
	tokensIn?: number
	tokensOut?: number
	cacheWrites?: number
	cacheReads?: number
	cost?: number
	cancelReason?: SkycodeApiReqCancelReason
	streamingFailedMessage?: string
	retryStatus?: {
		attempt: number
		maxAttempts: number
		delaySec: number
		errorSnippet?: string
	}
}

export type SkycodeApiReqCancelReason = "streaming_failed" | "user_cancelled" | "retries_exhausted"

export const COMPLETION_RESULT_CHANGES_FLAG = "HAS_CHANGES"
