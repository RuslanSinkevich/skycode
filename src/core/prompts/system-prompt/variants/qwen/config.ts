import { ModelFamily } from "@/shared/prompts"
import { Logger } from "@/shared/services/Logger"
import { SkycodeDefaultTool } from "@/shared/tools"
import { isQwenModelFamily } from "@/utils/model-utils"
import { COMMON_PROMPT_COMPONENTS, createVariant } from "../variant-builder"
import { validateVariant } from "../variant-validator"

export const config = createVariant(ModelFamily.QWEN)
	.description("Prompt optimized for Qwen models with clear, compact instructions.")
	.version(1)
	.tags("qwen", "stable")
	.labels({
		stable: 1,
		production: 1,
	})
	.matcher((context) => {
		return isQwenModelFamily(context.providerInfo.model.id)
	})
	.components(...COMMON_PROMPT_COMPONENTS)
	.tools(
		// Essential tools
		SkycodeDefaultTool.FILE_READ,
		SkycodeDefaultTool.READ_SYMBOL,
		SkycodeDefaultTool.FILE_NEW,
		SkycodeDefaultTool.FILE_EDIT,
		SkycodeDefaultTool.BASH,
		SkycodeDefaultTool.CHECK_BACKGROUND,
		SkycodeDefaultTool.ATTEMPT,
		SkycodeDefaultTool.ASK,
		SkycodeDefaultTool.SHOW_VISUAL,
		SkycodeDefaultTool.SHOW_CHART,
		SkycodeDefaultTool.MEMORY_REMEMBER,
		SkycodeDefaultTool.MEMORY_FORGET,
		SkycodeDefaultTool.PLAN_MODE,
		// Search tools
		SkycodeDefaultTool.CODEBASE_SEARCH,
		SkycodeDefaultTool.SEARCH,
		SkycodeDefaultTool.LIST_FILES,
		SkycodeDefaultTool.GLOB,
		SkycodeDefaultTool.LIST_CODE_DEF,
		SkycodeDefaultTool.READ_DIAGNOSTICS,
		// MCP (kept for compatibility)
		SkycodeDefaultTool.MCP_USE,
	)
	.placeholders({
		MODEL_FAMILY: "qwen",
	})
	.config({})
	.build()

const validationResult = validateVariant({ ...config, id: "qwen" }, { strict: true })
if (!validationResult.isValid) {
	Logger.error("Qwen variant configuration validation failed:", validationResult.errors)
	throw new Error(`Invalid Qwen variant configuration: ${validationResult.errors.join(", ")}`)
}

if (validationResult.warnings.length > 0) {
	Logger.warn("Qwen variant configuration warnings:", validationResult.warnings)
}

export type QwenVariantConfig = typeof config
