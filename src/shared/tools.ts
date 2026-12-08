import { Tool as AnthropicTool } from "@anthropic-ai/sdk/resources/index"
import { FunctionDeclaration as GoogleTool } from "@google/genai"
import { ChatCompletionTool as OpenAITool } from "openai/resources/chat/completions"

export type SkycodeTool = OpenAITool | AnthropicTool | GoogleTool

// Define available tool ids
export enum SkycodeDefaultTool {
	ASK = "ask_followup_question",
	ATTEMPT = "attempt_completion",
	BASH = "execute_command",
	FILE_EDIT = "replace_in_file",
	FILE_READ = "read_file",
	READ_SYMBOL = "read_symbol",
	FILE_NEW = "write_to_file",
	SEARCH = "search_files",
	LIST_FILES = "list_files",
	LIST_CODE_DEF = "list_code_definition_names",
	BROWSER = "browser_action",
	MCP_USE = "use_mcp_tool",
	MCP_ACCESS = "access_mcp_resource",
	MCP_DOCS = "load_mcp_documentation",
	NEW_TASK = "new_task",
	PLAN_MODE = "plan_mode_respond",
	ACT_MODE = "act_mode_respond",
	TODO = "focus_chain",
	WEB_FETCH = "web_fetch",
	WEB_SEARCH = "web_search",
	CONDENSE = "condense",
	SUMMARIZE_TASK = "summarize_task",
	NEW_RULE = "new_rule",
	APPLY_PATCH = "apply_patch",
	GENERATE_EXPLANATION = "generate_explanation",
	USE_SKILL = "use_skill",
	READ_DIAGNOSTICS = "read_diagnostics",
	CODEBASE_SEARCH = "codebase_search",
	GLOB = "glob",
	// Jupyter notebook editing
	EDIT_NOTEBOOK = "edit_notebook",
	// Упрощённые инструменты редактирования (для слабых моделей)
	DELETE_BLOCK = "delete_block",
	REPLACE_TEXT = "replace_text",
	FILE_DELETE = "delete_file",
	// Background command checking
	CHECK_BACKGROUND = "check_background_command",
	// [SKYCODE] Статичная HTML/SVG-визуализация в чате
	SHOW_VISUAL = "show_visual",
	SHOW_CHART = "show_chart",
	// [SKYCODE] Долговременная память (core/memory)
	MEMORY_REMEMBER = "remember",
	MEMORY_FORGET = "forget",
}

// Project mutation policy used both by tool declaration and execution.
export const PROJECT_WRITE_TOOLS: readonly SkycodeDefaultTool[] = [
	SkycodeDefaultTool.FILE_NEW,
	SkycodeDefaultTool.FILE_EDIT,
	SkycodeDefaultTool.NEW_RULE,
	SkycodeDefaultTool.APPLY_PATCH,
	SkycodeDefaultTool.EDIT_NOTEBOOK,
	SkycodeDefaultTool.FILE_DELETE,
	SkycodeDefaultTool.DELETE_BLOCK,
	SkycodeDefaultTool.REPLACE_TEXT,
]

export const READ_ONLY_MODE_RESTRICTED_TOOLS: readonly SkycodeDefaultTool[] = [
	...PROJECT_WRITE_TOOLS,
	SkycodeDefaultTool.BASH,
	SkycodeDefaultTool.BROWSER,
	SkycodeDefaultTool.MCP_USE,
	SkycodeDefaultTool.MCP_ACCESS,
	SkycodeDefaultTool.MCP_DOCS,
]

export const LIGHTWEIGHT_MODE_RESTRICTED_TOOLS: readonly SkycodeDefaultTool[] = [
	SkycodeDefaultTool.BASH,
	SkycodeDefaultTool.FILE_EDIT,
	SkycodeDefaultTool.APPLY_PATCH,
	SkycodeDefaultTool.FILE_DELETE,
]

export const isReadOnlyMode = (mode: string | undefined): boolean => mode === "ask" || mode === "chat"

// Array of all tool names for compatibility
// Automatically generated from the enum values
export const toolUseNames = Object.values(SkycodeDefaultTool) as SkycodeDefaultTool[]

// Tools that are safe to run in parallel with the initial checkpoint commit
// These are tools that do not modify the workspace state
export const READ_ONLY_TOOLS = [
	SkycodeDefaultTool.LIST_FILES,
	SkycodeDefaultTool.FILE_READ,
	SkycodeDefaultTool.READ_SYMBOL,
	SkycodeDefaultTool.SEARCH,
	SkycodeDefaultTool.LIST_CODE_DEF,
	SkycodeDefaultTool.BROWSER,
	SkycodeDefaultTool.ASK,
	SkycodeDefaultTool.SHOW_VISUAL,
	SkycodeDefaultTool.SHOW_CHART,
	SkycodeDefaultTool.WEB_SEARCH,
	SkycodeDefaultTool.WEB_FETCH,
	SkycodeDefaultTool.USE_SKILL,
	SkycodeDefaultTool.READ_DIAGNOSTICS,
	SkycodeDefaultTool.GLOB,
] as const

// Exploration-only tools — used for anti-loop detection in weak models.
// If the model calls only these tools N times in a row without any edits/commands,
// it's likely stuck in an investigation loop.
export const EXPLORATION_ONLY_TOOLS: readonly string[] = [
	SkycodeDefaultTool.LIST_FILES,
	SkycodeDefaultTool.FILE_READ,
	SkycodeDefaultTool.READ_SYMBOL,
	SkycodeDefaultTool.SEARCH,
	SkycodeDefaultTool.LIST_CODE_DEF,
	SkycodeDefaultTool.CODEBASE_SEARCH,
	SkycodeDefaultTool.GLOB,
	SkycodeDefaultTool.READ_DIAGNOSTICS,
] as const
