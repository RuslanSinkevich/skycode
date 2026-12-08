import type { ApiProviderInfo } from "@/core/api"

/** Deep planning follows the same workflow for every model and tool protocol. */
export function getDeepPlanningPrompt(
	focusChainSettings?: { enabled: boolean },
	_providerInfo?: ApiProviderInfo,
	_enableNativeToolCalls?: boolean,
): string {
	return `<explicit_instructions type="deep-planning">
Create an evidence-based implementation plan; do not implement the solution yet.
1. Investigate relevant files, symbols, dependencies and tests with available read/search tools. Use read-only commands only when permitted and needed. Do not scan unrelated files or dependencies.
2. Resolve material uncertainties. Ask only questions that cannot be answered from evidence and affect the plan.
3. Produce a practical plan with scope, affected files/types/functions, proposed changes, risks, dependencies, test strategy and ordered implementation steps. Use exact paths and identifiers when verified. If permitted, save it as implementation_plan.md without overwriting unrelated work; otherwise present the complete plan without writing.
4. Prepare a new_task preview with a self-contained handoff, including the plan path if saved, key decisions, constraints and the implementation checklist. Call new_task with its context parameter using the active protocol. If that tool is unavailable, present the plan directly and explain the limitation.
${focusChainSettings?.enabled ? "Keep task_progress current when a tool declares that parameter. " : ""}Do not start implementation until authorized. Respect the current mode and all tool permissions.
Below is the user's request.
</explicit_instructions>
`
}

export type { DeepPlanningRegistry, DeepPlanningVariant } from "./types"
