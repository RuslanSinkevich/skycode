import { SystemPromptSection } from "../templates/placeholders"
import { TemplateEngine } from "../templates/TemplateEngine"
import type { PromptVariant, SystemPromptContext } from "../types"

export function getCurrentModeInstructions(context: SystemPromptContext): string {
	const mode = context.mode ?? context.providerInfo?.mode ?? "act"
	switch (mode) {
		case "plan":
			return `PLAN MODE

Gather only the context needed to propose a solution; do not implement changes. Use plan_mode_respond to discuss findings, trade-offs and a concrete plan. If implementation is requested, wait for the user's mode switch (or the configured automatic transition). For general questions, answer without unnecessary exploration.`
		case "ask":
			return `ASK MODE

Read-only code exploration and Q&A. Do not modify files, run commands or invoke browser/MCP operations. Use declared read/search tools when needed and present findings. Explain proposed changes without implementing them.`
		case "chat":
			return `CHAT MODE

Answer conversationally from available knowledge and conversation context. Use declared read-only tools only if the user explicitly asks. Do not modify files or run commands. Deliver responses via plan_mode_respond.`
		case "debug":
			return `DEBUG MODE

Gather evidence, form and test hypotheses, identify the root cause, implement a justified fix and verify it. Prefer diagnostics/logs over guesses. State uncertainty and distinguish verified results from hypotheses. Respect user instructions and approval requirements.`
		default:
			return `ACT MODE

Deliver the requested result. Investigation and planning can themselves be complete deliverables. Tool access is not permission to ignore the user's instructions: if they require a plan or explicit go-ahead before changes, present the plan and wait. Use attempt_completion for the final result.`
	}
}

export async function getActVsPlanModeSection(variant: PromptVariant, context: SystemPromptContext): Promise<string> {
	const template = variant.componentOverrides?.[SystemPromptSection.ACT_VS_PLAN]?.template || getCurrentModeInstructions
	return new TemplateEngine().resolve(template, context, {})
}
