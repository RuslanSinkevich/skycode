import { ModelFamily } from "@/shared/prompts"
import { Logger } from "@/shared/services/Logger"
import { SkycodeDefaultTool } from "@/shared/tools"
import { COMMON_PROMPT_COMPONENTS, createVariant } from "../variant-builder"
import { validateVariant } from "../variant-validator"

export const config = createVariant(ModelFamily.GENERIC)
	.description("Standard capability-based tool profile, independent of model family.")
	.version(1)
	.tags("fallback", "stable")
	.labels({
		stable: 1,
		fallback: 1,
		use_native_tools: 1,
	})
	.matcher(() => true)
	.components(...COMMON_PROMPT_COMPONENTS)
	.tools(
		// Priority 1: File operations (main work)
		SkycodeDefaultTool.FILE_READ,
		SkycodeDefaultTool.READ_SYMBOL,
		SkycodeDefaultTool.FILE_NEW,
		SkycodeDefaultTool.FILE_EDIT,
		SkycodeDefaultTool.EDIT_NOTEBOOK,
		// Priority 2: Search & exploration
		SkycodeDefaultTool.CODEBASE_SEARCH,
		SkycodeDefaultTool.SEARCH,
		SkycodeDefaultTool.LIST_FILES,
		SkycodeDefaultTool.GLOB,
		SkycodeDefaultTool.LIST_CODE_DEF,
		SkycodeDefaultTool.READ_DIAGNOSTICS,
		// Priority 3: External sources
		SkycodeDefaultTool.WEB_SEARCH,
		SkycodeDefaultTool.WEB_FETCH,
		SkycodeDefaultTool.MCP_USE,
		SkycodeDefaultTool.MCP_ACCESS,
		SkycodeDefaultTool.MCP_DOCS,
		SkycodeDefaultTool.BROWSER,
		// Priority 4: Shell (lower priority for generic — weak models abuse it)
		SkycodeDefaultTool.BASH,
		SkycodeDefaultTool.CHECK_BACKGROUND,
		// Priority 5: Auxiliary
		SkycodeDefaultTool.TODO,
		SkycodeDefaultTool.GENERATE_EXPLANATION,
		SkycodeDefaultTool.USE_SKILL,
		// Priority 6: Flow control (lowest — model should DO work, not ask/switch)
		SkycodeDefaultTool.ATTEMPT,
		SkycodeDefaultTool.PLAN_MODE,
		SkycodeDefaultTool.ACT_MODE,
		SkycodeDefaultTool.ASK,
		SkycodeDefaultTool.SHOW_VISUAL,
		SkycodeDefaultTool.SHOW_CHART,
		SkycodeDefaultTool.MEMORY_REMEMBER,
		SkycodeDefaultTool.MEMORY_FORGET,
	)
	.placeholders({
		MODEL_FAMILY: "generic",
	})
	.config({})
	.build()

// Compile-time validation
const validationResult = validateVariant({ ...config, id: "generic" }, { strict: true })
if (!validationResult.isValid) {
	Logger.error("Generic variant configuration validation failed:", validationResult.errors)
	throw new Error(`Invalid generic variant configuration: ${validationResult.errors.join(", ")}`)
}

if (validationResult.warnings.length > 0) {
	Logger.warn("Generic variant configuration warnings:", validationResult.warnings)
}

// Export type information for better IDE support
export type GenericVariantConfig = typeof config
