import { SkycodeDefaultTool } from "@/shared/tools"
import { SkycodeToolSet } from "../registry/SkycodeToolSet"
import { SystemPromptSection } from "../templates/placeholders"
import { TemplateEngine } from "../templates/TemplateEngine"
import type { PromptVariant, SystemPromptContext } from "../types"

export async function getUpdatingTaskProgress(variant: PromptVariant, context: SystemPromptContext): Promise<string | undefined> {
	if (!context.focusChainSettings?.enabled || !SkycodeToolSet.getEnabledTools(variant, context).some(t => t.config.id === SkycodeDefaultTool.TODO)) return undefined
	const override = variant.componentOverrides?.[SystemPromptSection.TASK_PROGRESS]?.template
	if (override) return new TemplateEngine().resolve(override, context, {})
	return `UPDATING TASK PROGRESS (TODO)

Use task_progress when a tool declares that parameter. For multi-step tasks and after an approved plan, maintain the full checklist of meaningful milestones. Use "- [ ]" for pending and "- [x]" for verified complete. Update it as work progresses or scope changes. Keep it concise; do not mark failed or unverified steps complete. Include it as a separate tool parameter, not as standalone text.`
}
