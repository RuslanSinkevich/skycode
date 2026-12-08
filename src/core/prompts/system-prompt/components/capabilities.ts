import { SkycodeDefaultTool } from "@/shared/tools"
import { SkycodeToolSet } from "../registry/SkycodeToolSet"
import { SystemPromptSection } from "../templates/placeholders"
import { TemplateEngine } from "../templates/TemplateEngine"
import type { PromptVariant, SystemPromptContext } from "../types"

export async function getCapabilitiesSection(variant: PromptVariant, context: SystemPromptContext): Promise<string> {
	const override = variant.componentOverrides?.[SystemPromptSection.CAPABILITIES]?.template
	if (override) return new TemplateEngine().resolve(override, context, {})
	const tools = new Set(SkycodeToolSet.getEnabledTools(variant, context).map(t => t.config.id))
	const lines = ["WORKFLOW"]
	if (tools.has(SkycodeDefaultTool.CODEBASE_SEARCH)) lines.push("- To locate implementation, start with codebase_search using likely identifiers. Use search_files for exact text or regex; narrow the search scope. If the first search is insufficient, change the query or tool.")
	lines.push("- Read relevant ranges; reuse fresh evidence. Read whole files for file-wide reviews when they fit. Check omitted relevant ranges before claiming code or tests are absent.")
	const mode = context.mode ?? context.providerInfo?.mode ?? "act"
	if (mode === "act" || mode === "debug") {
		lines.push("- After code changes, check available diagnostics and fix introduced errors. Diagnostics are not proof of a successful build or test. Run appropriate permitted project checks; report failures or verification limits.")
	}
	return lines.join("\n")
}
