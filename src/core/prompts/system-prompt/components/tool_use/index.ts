import { isGPT5ModelFamily } from "@utils/model-utils"
import { SystemPromptSection } from "../../templates/placeholders"
import { TemplateEngine } from "../../templates/TemplateEngine"
import type { PromptVariant, SystemPromptContext } from "../../types"
import { getToolUseFormattingSection } from "./formatting"
import { getToolUseGuidelinesSection } from "./guidelines"
import { getToolUseToolsSection } from "./tools"

export async function getToolUseSection(variant: PromptVariant, context: SystemPromptContext): Promise<string> {
	const native = variant.labels.use_native_tools === 1 && context.enableNativeToolCalls === true
	const parallel = context.enableParallelToolCalling || isGPT5ModelFamily(context.providerInfo?.model?.id ?? "")
	const policy = parallel
		? "You may group independent read-only calls. Wait for results before dependent actions; do not group conflicting edits."
		: "Call one tool per message. Wait for its result before the next call."
	const guidelines = await getToolUseGuidelinesSection(variant, context)
	const override = variant.componentOverrides?.[SystemPromptSection.TOOL_USE]?.template
	if (override) {
		return new TemplateEngine().resolve(override, context, {
			TOOL_USE_FORMATTING_SECTION: native ? "" : await getToolUseFormattingSection(variant, context),
			TOOLS_SECTION: native ? "" : await getToolUseToolsSection(variant, context),
			TOOL_USE_EXAMPLES_SECTION: "",
			TOOL_USE_GUIDELINES_SECTION: guidelines,
			CWD: context.cwd,
		})
	}
	const header = `TOOL USE\n${policy}\n${guidelines}`
	if (native) return header + "\nUse the declared native tool schemas; do not emit XML tool calls."
	return [header, await getToolUseFormattingSection(variant, context), await getToolUseToolsSection(variant, context)].join("\n\n")
}
