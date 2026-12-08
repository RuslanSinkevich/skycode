import { getAgentRoleText } from "../../components/agent_role"
import { SystemPromptSection } from "../../templates/placeholders"
import type { SystemPromptContext } from "../../types"

// Hermes reasoning protocol adapter; shared behavior lives in the common components.
export const hermesComponentOverrides = {
	[SystemPromptSection.AGENT_ROLE]: {
		template: (context: SystemPromptContext) => getAgentRoleText(context) + " Use <think>...</think> for reasoning before the answer or tool call.",
	},
}
