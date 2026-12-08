import { SystemPromptSection } from "../templates/placeholders"
import { TemplateEngine } from "../templates/TemplateEngine"
import type { PromptVariant, SystemPromptContext } from "../types"

export const getAgentRoleText = (context: SystemPromptContext): string => {
	const mode = context.mode ?? context.providerInfo?.mode ?? "act"
	const role = mode === "chat"
		? "You are Skycode AI, a conversational assistant. Do not assume every question is about code."
		: "You are Skycode AI, a software engineering assistant. Understand the task, act on evidence, and deliver the requested result."
	const language = context.alwaysThinkInPreferredLanguage
		? ` Think in ${context.preferredLanguage || "the user's preferred language"}. Preserve code and technical identifiers.`
		: ""
	// Hermes text-only compatibility: a reasoning delimiter, not a separate behavior.
	const reasoningFormat = !context.enableNativeToolCalls && /hermes/i.test(context.providerInfo?.model?.id ?? "")
		? " Use <think>...</think> for reasoning before the answer or tool call."
		: ""
	return role + language + reasoningFormat
}

export async function getAgentRoleSection(variant: PromptVariant, context: SystemPromptContext): Promise<string> {
	const template = variant.componentOverrides?.[SystemPromptSection.AGENT_ROLE]?.template || getAgentRoleText
	return new TemplateEngine().resolve(template, context, {})
}
