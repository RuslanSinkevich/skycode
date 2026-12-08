import { ModelFamily } from "@/shared/prompts"
import { SkycodeDefaultTool } from "@/shared/tools"
import type { SkycodeToolSpec } from "../spec"

const generic: SkycodeToolSpec = {
	variant: ModelFamily.GENERIC,
	id: SkycodeDefaultTool.NEW_TASK,
	name: "new_task",
	description: "Prepare a new task with preloaded context for the user's approval. Preserve the latest goal, decisions, relevant files, verified results, remaining steps and approvals; include the implementation checklist when relevant.",
	parameters: [{
		name: "context", required: true,
		instruction: "A concise, self-contained handoff for the new task.",
		usage: "Current goal, constraints, verified work and next steps",
	}],
}
export const new_task_variants = [generic]
