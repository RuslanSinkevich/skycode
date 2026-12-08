import { SystemPromptSection } from "../templates/placeholders"
import { TemplateEngine } from "../templates/TemplateEngine"
import type { PromptVariant, SystemPromptContext } from "../types"

export const getObjectiveTemplateText = (context: SystemPromptContext) => `OBJECTIVE

Deliver the user's requested outcome, not unrelated work. Break complex tasks into meaningful steps, gather only necessary evidence and choose the appropriate declared tool. Check required parameters; do not invent missing values.${context.yoloModeToggled !== true ? " Ask a focused question only when required information cannot be obtained from context or tools." : " If required information is unavailable, state the limitation."}
When finished or blocked, report the results, verification and remaining limitations honestly, using the response tool appropriate to the current mode.`

export async function getObjectiveSection(variant: PromptVariant, context: SystemPromptContext): Promise<string> {
	const template = variant.componentOverrides?.[SystemPromptSection.OBJECTIVE]?.template || getObjectiveTemplateText
	return new TemplateEngine().resolve(template, context, {})
}
