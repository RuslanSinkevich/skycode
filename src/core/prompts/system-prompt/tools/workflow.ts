import { ModelFamily } from "@/shared/prompts"
import { SkycodeDefaultTool } from "@/shared/tools"
import type { SkycodeToolSpec } from "../spec"
import { TASK_PROGRESS_PARAMETER } from "../types"

const summaryParameters: SkycodeToolSpec["parameters"] = [
	{ name: "context", required: true, instruction: "Concise continuation summary with the latest goal, constraints, verified work, blockers and next steps.", usage: "Continuation summary" },
	TASK_PROGRESS_PARAMETER,
]

export const workflow_tool_variants: SkycodeToolSpec[] = [
	{ variant: ModelFamily.GENERIC, id: SkycodeDefaultTool.SUMMARIZE_TASK, name: "summarize_task",
		description: "Compact the conversation automatically, preserving the current authorized task and essential evidence.", parameters: summaryParameters },
	{ variant: ModelFamily.GENERIC, id: SkycodeDefaultTool.CONDENSE, name: "condense",
		description: "Prepare a compact continuation summary for user approval.", parameters: summaryParameters },
	{ variant: ModelFamily.GENERIC, id: SkycodeDefaultTool.NEW_RULE, name: "new_rule",
		description: "Create a new explicitly requested Skycode rules file; do not overwrite existing rules.",
		parameters: [
			{ name: "path", required: true, instruction: "New Markdown path under .skycoderules.", usage: ".skycoderules/project-preferences.md" },
			{ name: "content", required: true, instruction: "Complete Markdown rule content grounded in user instructions.", usage: "## Brief overview" },
		] },
]
