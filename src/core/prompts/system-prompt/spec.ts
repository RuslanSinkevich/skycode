import { Tool as AnthropicTool } from "@anthropic-ai/sdk/resources/index"
import { FunctionDeclaration as GoogleTool, Type as GoogleToolParamType } from "@google/genai"
import { ChatCompletionTool as OpenAITool } from "openai/resources/chat/completions"
import { FunctionTool as OpenAIResponseFunctionTool, Tool as OpenAIResponseTool } from "openai/resources/responses/responses"
import { ModelFamily } from "@/shared/prompts"
import type { SkycodeDefaultTool } from "@/shared/tools"
import type { SystemPromptContext } from "./types"

export interface SkycodeToolSpec {
	variant: ModelFamily
	id: SkycodeDefaultTool
	name: string
	description: string
	instruction?: string
	contextRequirements?: (context: SystemPromptContext) => boolean
	parameters?: Array<SkycodeToolSpecParameter>
}

interface SkycodeToolSpecParameter {
	name: string
	required: boolean
	instruction: string | ((context: SystemPromptContext) => string)
	usage?: string
	dependencies?: SkycodeDefaultTool[]
	description?: string
	contextRequirements?: (context: SystemPromptContext) => boolean
	// TODO: Confirm if "integer" is actually supported across providers
	/**
	 * The type of the parameter. Default to string if not provided.
	 * Supported types: string, boolean, integer, array, object
	 */
	type?: "string" | "boolean" | "integer" | "array" | "object"
	/**
	 * For array types, this defines the schema of array items
	 */
	items?: any
	/**
	 * For object types, this defines the properties
	 */
	properties?: Record<string, any>
	/**
	 * Additional JSON Schema fields to preserve from MCP tools
	 */
	[key: string]: any
}

/**
 * [SKYCODE] Подрезка контекста (contextTrim.ts): необязательный release у всех инструментов, кроме
 * завершающих и вопросов. Схема нативных вызовов запрещает лишние поля, поэтому параметр нужен в ней явно.
 */
const RELEASE_EXCLUDED_TOOLS = new Set<string>(["attempt_completion", "ask_followup_question", "plan_mode_respond", "act_mode_respond"])

export const RELEASE_PARAM: SkycodeToolSpecParameter = {
	name: "release",
	required: false,
	instruction: "Optional. Free context: ids of [ctx:rN] blocks you no longer need, each with a one-line note of what to remember, e.g. 'r12: parse() calls validate(); r18: tests pass'.",
}

/** Нативный инструмент MCP-сервера: его аргументы уходят серверу, лишнее поле туда не нужно */
function isNativeMcpTool(tool: SkycodeToolSpec): boolean {
	return tool.id === "use_mcp_tool" && tool.name !== "use_mcp_tool"
}

function parametersWithRelease(tool: SkycodeToolSpec, context: SystemPromptContext): SkycodeToolSpecParameter[] | undefined {
	if (!context.contextTrimRelease || RELEASE_EXCLUDED_TOOLS.has(tool.name) || isNativeMcpTool(tool)) {
		return tool.parameters
	}
	return [...(tool.parameters ?? []), RELEASE_PARAM]
}

/**
 * Converts a SkycodeToolSpec into an OpenAI ChatCompletionTool definition
 * Docs: https://openrouter.ai/docs/features/tool-calling#step-1-inference-request-with-tools
 */
export function toolSpecFunctionDefinition(tool: SkycodeToolSpec, context: SystemPromptContext): OpenAITool {
	// Check if the tool should be included based on context requirements
	if (tool.contextRequirements && !tool.contextRequirements(context)) {
		throw new Error(`Tool ${tool.name} does not meet context requirements`)
	}

	// Build the properties object for parameters
	const properties: Record<string, any> = {}
	const required: string[] = []

	const toolParameters = parametersWithRelease(tool, context)
	if (toolParameters) {
		for (const param of toolParameters) {
			// Check if parameter should be included based on context requirements
			if (param.contextRequirements && !param.contextRequirements(context)) {
				continue
			}

			// Add to required array if parameter is required
			if (param.required) {
				required.push(param.name)
			}

			// Determine parameter type - use explicit type if provided.
			// Default to string
			const paramType: string = param.type || "string"

			// Build parameter schema
			const paramSchema: any = {
				type: paramType,
				description: replacer(resolveInstruction(param.instruction, context), context),
			}

			// Add items for array types
			if (paramType === "array" && param.items) {
				paramSchema.items = param.items
			}

			// Add properties for object types
			if (paramType === "object" && param.properties) {
				paramSchema.properties = param.properties
			}

			// Preserve any additional JSON Schema fields from MCP tools
			// (e.g., enum, format, minimum, maximum, etc.)
			const reservedKeys = new Set([
				"name",
				"required",
				"instruction",
				"usage",
				"dependencies",
				"description",
				"contextRequirements",
				"type",
				"items",
				"properties",
			])
			for (const key in param) {
				if (!reservedKeys.has(key) && param[key] !== undefined) {
					paramSchema[key] = param[key]
				}
			}

			properties[param.name] = paramSchema
		}
	}

	// Build the ChatCompletionTool object
	const chatCompletionTool: OpenAITool = {
		type: "function",
		function: {
			name: tool.name,
			description: replacer(tool.description, context),
			strict: false,
			parameters: {
				type: "object",
				properties,
				required,
				additionalProperties: false,
			},
		},
	}

	return chatCompletionTool
}

/**
 * Converts a SkycodeToolSpec into an Anthropic Tool definition
 */
export function toolSpecInputSchema(tool: SkycodeToolSpec, context: SystemPromptContext): AnthropicTool {
	// Check if the tool should be included based on context requirements
	if (tool.contextRequirements && !tool.contextRequirements(context)) {
		throw new Error(`Tool ${tool.name} does not meet context requirements`)
	}

	// Build the properties object for parameters
	const properties: Record<string, any> = {}
	const required: string[] = []

	const toolParameters = parametersWithRelease(tool, context)
	if (toolParameters) {
		for (const param of toolParameters) {
			// Check if parameter should be included based on context requirements
			if (param.contextRequirements && !param.contextRequirements(context)) {
				continue
			}

			// Add to required array if parameter is required
			if (param.required) {
				required.push(param.name)
			}

			// Determine parameter type - use explicit type if provided.
			// Default to string
			const paramType: string = param.type || "string"

			// Build parameter schema
			const paramSchema: any = {
				type: paramType,
				description: replacer(resolveInstruction(param.instruction, context), context),
			}

			// Add items for array types
			if (paramType === "array" && param.items) {
				paramSchema.items = param.items
			}

			// Add properties for object types
			if (paramType === "object" && param.properties) {
				paramSchema.properties = param.properties
			}

			// Preserve any additional JSON Schema fields from MCP tools
			// (e.g., enum, format, minimum, maximum, etc.)
			const reservedKeys = new Set([
				"name",
				"required",
				"instruction",
				"usage",
				"dependencies",
				"description",
				"contextRequirements",
				"type",
				"items",
				"properties",
			])
			for (const key in param) {
				if (!reservedKeys.has(key) && param[key] !== undefined) {
					paramSchema[key] = param[key]
				}
			}

			properties[param.name] = paramSchema
		}
	}

	// Build the Tool object
	const toolInputSchema: AnthropicTool = {
		name: tool.name,
		description: replacer(tool.description, context),
		input_schema: {
			type: "object",
			properties,
			required,
		},
	}

	return toolInputSchema
}

const GOOGLE_TOOL_PARAM_MAP: Record<string, string> = {
	string: "STRING",
	number: "NUMBER",
	integer: "INTEGER",
	boolean: "BOOLEAN",
	object: "OBJECT",
	array: "ARRAY",
}

// Convert JSON-schema types recursively; preserve the constraints Gemini can represent.
function toGoogleSchema(schema: Record<string, any>): Record<string, any> {
	const result: Record<string, any> = {
		type: GOOGLE_TOOL_PARAM_MAP[schema.type || "string"] || GoogleToolParamType.OBJECT,
	}
	if (schema.description) result.description = schema.description
	if (schema.enum) result.enum = schema.enum
	if (schema.items) result.items = toGoogleSchema(schema.items)
	if (schema.properties) {
		result.properties = Object.fromEntries(
			Object.entries<any>(schema.properties).filter(([key]) => key !== "$schema").map(([key, value]) => [key, toGoogleSchema(value)]),
		)
	}
	if (Array.isArray(schema.required)) result.required = schema.required
	for (const key of ["minimum", "maximum", "minItems", "maxItems", "format", "nullable"]) {
		if (schema[key] !== undefined) result[key] = schema[key]
	}
	return result
}

/**
 * Converts a SkycodeToolSpec into a Google Gemini function.
 * Docs: https://ai.google.dev/gemini-api/docs/function-calling
 */
export function toolSpecFunctionDeclarations(tool: SkycodeToolSpec, context: SystemPromptContext): GoogleTool {
	// Check if the tool should be included based on context requirements
	if (tool.contextRequirements && !tool.contextRequirements(context)) {
		throw new Error(`Tool ${tool.name} does not meet context requirements`)
	}

	// Build the parameters object for parameters
	const properties: Record<string, any> = {}
	const required: string[] = []

	const toolParameters = parametersWithRelease(tool, context)
	if (toolParameters) {
		for (const param of toolParameters) {
			// Check if parameter should be included based on context requirements
			if (param.contextRequirements && !param.contextRequirements(context)) {
				continue
			}

			if (!param.name) {
				continue
			}

			// Add to required array if parameter is required
			if (param.required) {
				required.push(param.name)
			}

			const paramSchema = toGoogleSchema({
				...param,
				type: param.type || "string",
				description: replacer(resolveInstruction(param.instruction, context), context),
			})
			properties[param.name] = paramSchema
		}
	}

	const googleTool: GoogleTool = {
		name: tool.name,
		description: replacer(tool.description, context),
		parameters: {
			type: GoogleToolParamType.OBJECT,
			properties,
			required,
		},
	}

	return googleTool
}

/**
 * Converts an OpenAI ChatCompletionTool into an Anthropic Tool definition
 */
export function openAIToolToAnthropic(openAITool: OpenAITool): AnthropicTool {
	if (openAITool.type === "function") {
		const func = openAITool.function
		return {
			name: func.name,
			description: func.description || "",
			input_schema: {
				type: "object",
				properties: func.parameters?.properties || {},
				required: Array.isArray(func.parameters?.required) ? func.parameters.required : [],
			},
		}
	}

	return {
		name: openAITool.custom.name,
		description: openAITool.custom.description || "",
		input_schema: {
			type: "object",
			required: openAITool.custom.format?.type === "text" ? ["text"] : [],
			properties:
				openAITool.custom.format?.type === "text" ? { text: { type: "string" } } : { grammar: { type: "object" } },
		},
	}
}

/**
 * Converts OpenAI tools to Response API format.
 * Filters for function-type tools and applies Response API defaults.
 */
export function toOpenAIResponseTools(openAITools: OpenAITool[]): OpenAIResponseTool[] {
	if (!openAITools) {
		return []
	}

	return openAITools
		.filter((tool): tool is OpenAITool & { type: "function" } => tool.type === "function")
		.map((tool) => ({
			type: "function" as const,
			name: tool.function.name,
			description: tool.function.description,
			parameters: (tool.function.parameters as { [key: string]: unknown } | null) ?? null,
			strict: tool.function.strict ?? true,
		}))
}

/**
 * Converts an OpenAI ChatCompletionTool into Response API format.
 */
export function toOpenAIResponsesAPITool(openAITool: OpenAITool): OpenAIResponseTool {
	if (openAITool.type === "function") {
		const fn = openAITool.function
		return {
			type: "function",
			name: fn.name,
			description: fn.description || "",
			strict: fn.strict || false,
			parameters: {
				type: "object",
				properties: fn.parameters?.properties || {},
				required: (fn.parameters?.required as string[]) || [],
			},
		} satisfies OpenAIResponseFunctionTool
	}

	// Handle custom tool type
	const custom = openAITool.custom
	const isTextFormat = custom.format?.type === "text"

	return {
		type: "function",
		name: custom.name,
		description: custom.description || "",
		strict: false,
		parameters: {
			type: "object",
			properties: isTextFormat ? { text: { type: "string" } } : { grammar: { type: "object" } },
			required: ["text"],
		},
	} satisfies OpenAIResponseTool
}

/**
 * Replaces template placeholders in description with viewport dimensions.
 */
function replacer(description: string, context: SystemPromptContext): string {
	const width = context.browserSettings?.viewport?.width || 900
	const height = context.browserSettings?.viewport?.height || 600

	return description
		.replaceAll("{{BROWSER_VIEWPORT_WIDTH}}", String(width))
		.replaceAll("{{BROWSER_VIEWPORT_HEIGHT}}", String(height))
		.replaceAll("{{CWD}}", context.cwd || process.cwd())
		.replaceAll("{{MULTI_ROOT_HINT}}", context.isMultiRootEnabled ? " Use @workspace:path syntax (e.g. @frontend:src/index.ts)." : "")
}

/**
 * Resolves an instruction that may be a string or a function.
 */
export function resolveInstruction(
	instruction: string | ((context: SystemPromptContext) => string),
	context: SystemPromptContext,
): string {
	return typeof instruction === "function" ? instruction(context) : instruction
}
