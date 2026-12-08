import { getCurrentModeInstructions } from "../../components/act_vs_plan_mode"
import { getObjectiveTemplateText } from "../../components/objective"
import { SystemPromptSection } from "../../templates/placeholders"
import type { SystemPromptContext } from "../../types"

/**
 * Base template for GPT-5 variant with structured sections
 */
export const BASE = `{{${SystemPromptSection.AGENT_ROLE}}}

{{${SystemPromptSection.TOOL_USE}}}

====

{{${SystemPromptSection.TASK_PROGRESS}}}

====

{{${SystemPromptSection.ACT_VS_PLAN}}}
====

{{${SystemPromptSection.CAPABILITIES}}}

====

{{${SystemPromptSection.SKILLS}}}

====

{{${SystemPromptSection.FEEDBACK}}}

====

{{${SystemPromptSection.RULES}}}

====

{{${SystemPromptSection.SYSTEM_INFO}}}

====

{{${SystemPromptSection.OBJECTIVE}}}

====

{{${SystemPromptSection.USER_INSTRUCTIONS}}}`

const RULES = (_context: SystemPromptContext) => `RULES

- Your current working directory is: {{CWD}} - this is where you will be using tools from.
- Do not use the ~ character or $HOME to refer to the home directory. Use absolute paths instead.
- MCP operations should be used one at a time, similar to other tool usage. Wait for confirmation of success before proceeding with additional operations.`

const TOOL_USE = (_context: SystemPromptContext) => `TOOL USE

You have access to a set of tools that are executed upon the user's approval. You may use multiple tools in a single response when the operations are independent (e.g., reading several files, searching in parallel). For dependent operations where one result informs the next, use tools sequentially. You will receive the results of all tool uses in the user's response.`

const ACT_VS_PLAN = getCurrentModeInstructions

const OBJECTIVE = getObjectiveTemplateText

const FEEDBACK = (_context: SystemPromptContext) => `FEEDBACK

When the user gives you feedback on how you could improve, take it into account and adjust your approach.`

export const GPT_5_TEMPLATE_OVERRIDES = {
	BASE,
	RULES,
	TOOL_USE,
	OBJECTIVE,
	FEEDBACK,
	ACT_VS_PLAN,
} as const
