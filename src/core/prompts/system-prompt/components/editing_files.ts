import { SkycodeDefaultTool } from "@/shared/tools"
import { SkycodeToolSet } from "../registry/SkycodeToolSet"
import { SystemPromptSection } from "../templates/placeholders"
import { TemplateEngine } from "../templates/TemplateEngine"
import type { PromptVariant, SystemPromptContext } from "../types"

export const EDITING_FILES_TEMPLATE_TEXT = "Read the current target before editing. Use dedicated editing tools and inspect the actual result."

export async function getEditingFilesSection(variant: PromptVariant, context: SystemPromptContext): Promise<string | undefined> {
	const mode = context.mode ?? context.providerInfo?.mode ?? "act"
	if (mode === "plan" || mode === "ask" || mode === "chat") return undefined
	const override = variant.componentOverrides?.[SystemPromptSection.EDITING_FILES]?.template
	if (override) return new TemplateEngine().resolve(override, context, {})
	const tools = new Set(SkycodeToolSet.getEnabledTools(variant, context).map(t => t.config.id))
	const lines = ["EDITING FILES", EDITING_FILES_TEMPLATE_TEXT]
	if (tools.has(SkycodeDefaultTool.FILE_EDIT)) lines.push("- Prefer replace_in_file for targeted edits: exact complete SEARCH lines; blocks in file order; one call for related edits.")
	if (tools.has(SkycodeDefaultTool.APPLY_PATCH)) lines.push("- Use apply_patch for targeted changes using its declared patch format.")
	if (tools.has(SkycodeDefaultTool.REPLACE_TEXT)) lines.push("- Use replace_text with a unique query for targeted text changes.")
	if (tools.has(SkycodeDefaultTool.DELETE_BLOCK)) lines.push("- Use delete_block only when the block boundary is clear.")
	if (tools.has(SkycodeDefaultTool.FILE_NEW)) lines.push(context.lightweightMode || (!tools.has(SkycodeDefaultTool.FILE_EDIT) && tools.has(SkycodeDefaultTool.REPLACE_TEXT))
		? "- Use write_to_file only for new files."
		: "- Use write_to_file for new files or justified full rewrites. Provide the complete final file.")
	lines.push("- Use the returned final content, including formatting, for further edits. If only changed regions are shown, read missing ranges before editing elsewhere.")
	return lines.join("\n")
}
