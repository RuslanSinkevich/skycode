import type { ToolUse } from "@core/assistant-message"
import { SKYCODE_MCP_TOOL_IDENTIFIER } from "@/shared/mcp"
import { SkycodeDefaultTool } from "@/shared/tools"
import type { ToolResponse } from "../index"
import type { TaskConfig } from "./types/TaskConfig"
import type { StronglyTypedUIHelpers } from "./types/UIHelpers"

export interface IToolHandler {
	readonly name: SkycodeDefaultTool
	execute(config: TaskConfig, block: ToolUse): Promise<ToolResponse>
	getDescription(block: ToolUse): string
}

export interface IPartialBlockHandler {
	handlePartialBlock(block: ToolUse, uiHelpers: StronglyTypedUIHelpers): Promise<void>
}

export interface IFullyManagedTool extends IToolHandler, IPartialBlockHandler {
	// Marker interface for tools that handle their own complete approval flow
}

/**
 * A wrapper class that allows a single tool handler to be registered under multiple names.
 * This provides proper typing for tools that share the same implementation logic.
 */
export class SharedToolHandler implements IFullyManagedTool {
	constructor(
		public readonly name: SkycodeDefaultTool,
		private baseHandler: IFullyManagedTool,
	) {}

	getDescription(block: ToolUse): string {
		return this.baseHandler.getDescription(block)
	}

	async execute(config: TaskConfig, block: ToolUse): Promise<ToolResponse> {
		return this.baseHandler.execute(config, block)
	}

	async handlePartialBlock(block: ToolUse, uiHelpers: StronglyTypedUIHelpers): Promise<void> {
		return this.baseHandler.handlePartialBlock(block, uiHelpers)
	}
}

/**
 * Coordinates tool execution by routing to registered handlers.
 * Falls back to legacy switch for unregistered tools.
 */
// File mutations share a single DiffSystem (including its batch and rendering state).
const fileMutationTools = new Set<SkycodeDefaultTool>([
	SkycodeDefaultTool.FILE_NEW, SkycodeDefaultTool.FILE_EDIT, SkycodeDefaultTool.NEW_RULE,
	SkycodeDefaultTool.DELETE_BLOCK, SkycodeDefaultTool.REPLACE_TEXT, SkycodeDefaultTool.APPLY_PATCH,
	SkycodeDefaultTool.EDIT_NOTEBOOK, SkycodeDefaultTool.FILE_DELETE,
])
let fileMutationInProgress = false

export class ToolExecutorCoordinator {
	private handlers = new Map<string, IToolHandler>()

	/**
	 * Register a tool handler
	 */
	register(handler: IToolHandler): void {
		this.handlers.set(handler.name, handler)
	}

	/**
	 * Check if a handler is registered for the given tool
	 */
	has(toolName: string): boolean {
		return this.handlers.has(toolName)
	}

	/**
	 * Get a handler for the given tool name
	 */
	getHandler(toolName: string): IToolHandler | undefined {
		// HACK: Normalize MCP tool names to the standard handler
		if (toolName.includes(SKYCODE_MCP_TOOL_IDENTIFIER)) {
			toolName = SkycodeDefaultTool.MCP_USE
		}
		return this.handlers.get(toolName)
	}

	/**
	 * Execute a tool through its registered handler
	 */
	async execute(config: TaskConfig, block: ToolUse): Promise<ToolResponse> {
		const handler = this.handlers.get(block.name)
		if (!handler) {
			throw new Error(`No handler registered for tool: ${block.name}`)
		}
		if (!fileMutationTools.has(block.name)) return handler.execute(config, block)
		if (fileMutationInProgress) {
			throw new Error("Another file edit is in progress. Perform read-only work or retry later.")
		}
		fileMutationInProgress = true
		try {
			if (config.taskState.abort) throw new Error("Skycode instance aborted")
			return await handler.execute(config, block)
		} finally {
			fileMutationInProgress = false
		}
	}
}
