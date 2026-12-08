import { ModelFamily } from "@/shared/prompts"
import { SkycodeDefaultTool } from "@/shared/tools"
import type { SkycodeToolSpec } from "../spec"

const id = SkycodeDefaultTool.ATTEMPT

const generic: SkycodeToolSpec = {
	variant: ModelFamily.GENERIC,
	id,
	name: "attempt_completion",
	description: "Present the final requested result, including what was verified and any remaining blockers. Use actual tool results; do not claim success for failed, rejected or unverified actions. Prior tool failures do not prevent an honest final report. An optional command may demonstrate the result when useful and permitted.",
	parameters: [
		{
			name: "result",
			required: true,
			instruction: "The result of the tool use. This should be a clear, specific description of the result.",
			usage: "Your final result description here",
		},
		{
			name: "command",
			required: false,
			contextRequirements: (context) => !context.lightweightMode && ["act", "debug"].includes(context.mode ?? context.providerInfo?.mode ?? "act"),
			instruction:
				"A CLI command to execute to show a live demo of the result to the user. For example, use `start localhost:3000` to start a locally running development server. ONLY use this for launching servers, opening web URLs, or running executables. Do NOT use `open`, `cat`, `echo`, or any command that merely opens a file or prints text — the user can already see edited files in the editor. If the task was just editing files, do NOT provide a command at all.",
			usage: "Your command here (optional)",
		},
		// Different than the vanilla ASK_PROGRESS_PARAMETER
		{
			name: "task_progress",
			required: false,
			instruction:
				"A checklist showing task progress after this tool use is completed. (See 'Updating Task Progress' section for more details)",
			usage: "Checklist here (required if you used task_progress in previous tool uses)",
			dependencies: [SkycodeDefaultTool.TODO],
			description:
				"If you were using task_progress to update the task progress, you must include the completed list in the result as well.",
		},
	],
}

const GPT_5: SkycodeToolSpec = {
	variant: ModelFamily.GPT_5,
	id,
	name: "attempt_completion",
	description: "Present the final requested result, including what was verified and any remaining blockers. Use actual tool results; do not claim success for failed, rejected or unverified actions. Prior tool failures do not prevent an honest final report. An optional command may demonstrate the result when useful and permitted.",
	parameters: [
		{
			name: "result",
			required: true,
			instruction: "The result of the tool use. This should be a clear, specific description of the result.",
			usage: "Your final result description here",
		},
		{
			name: "command",
			required: false,
			contextRequirements: (context) => !context.lightweightMode && ["act", "debug"].includes(context.mode ?? context.providerInfo?.mode ?? "act"),
			instruction:
				"A CLI command to execute to show a live demo of the result to the user. For example, use `start localhost:3000` to start a locally running development server. ONLY use this for launching servers, opening web URLs, or running executables. Do NOT use `open`, `cat`, `echo`, or any command that merely opens a file or prints text — the user can already see edited files in the editor. If the task was just editing files, do NOT provide a command at all.",
			usage: "Your command here (optional)",
		},
		// Different than the vanilla ASK_PROGRESS_PARAMETER
		{
			name: "task_progress",
			required: false,
			instruction:
				"A checklist showing task progress after this tool use is completed. (See 'Updating Task Progress' section for more details)",
			usage: "Checklist here (required if you used task_progress in previous tool uses)",
			dependencies: [SkycodeDefaultTool.TODO],
			description:
				"If you were using task_progress to update the task progress, you must include the completed list in the result as well.",
		},
	],
}

const QWEN: SkycodeToolSpec = {
	variant: ModelFamily.QWEN,
	id,
	name: "attempt_completion",
	description: "Present the final requested result, including what was verified and any remaining blockers. Use actual tool results; do not claim success for failed, rejected or unverified actions. Prior tool failures do not prevent an honest final report. An optional command may demonstrate the result when useful and permitted.",
	parameters: [
		{
			name: "result",
			required: true,
			instruction: "The result of the tool use. This should be a clear, specific description of the result.",
			usage: "Your final result description here",
		},
		{
			name: "command",
			required: false,
			contextRequirements: (context) => !context.lightweightMode && ["act", "debug"].includes(context.mode ?? context.providerInfo?.mode ?? "act"),
			instruction:
				"A CLI command to execute to show a live demo of the result to the user. For example, use `start localhost:3000` to start a locally running development server. ONLY use this for launching servers, opening web URLs, or running executables. Do NOT use `open`, `cat`, `echo`, or any command that merely opens a file or prints text — the user can already see edited files in the editor. If the task was just editing files, do NOT provide a command at all.",
			usage: "Your command here (optional)",
		},
		{
			name: "task_progress",
			required: false,
			instruction:
				"A checklist showing task progress after this tool use is completed. (See 'Updating Task Progress' section for more details)",
			usage: "Checklist here (required if you used task_progress in previous tool uses)",
			dependencies: [SkycodeDefaultTool.TODO],
			description:
				"If you were using task_progress to update the task progress, you must include the completed list in the result as well.",
		},
	],
}

const NATIVE_NEXT_GEN: SkycodeToolSpec = {
	variant: ModelFamily.NATIVE_NEXT_GEN,
	id,
	name: "attempt_completion",
	description:
		"Present the requested result concisely, with verified outcomes and any remaining blockers. Do not claim success for failed or unverified actions. Include an updated task_progress checklist if used.",
	parameters: [
		{
			name: "result",
			required: true,
			instruction: "A clear, brief and very short (1-2 paragraph) summary of the final result of the task.",
		},
		{
			name: "command",
			required: false,
			contextRequirements: (context) => !context.lightweightMode && ["act", "debug"].includes(context.mode ?? context.providerInfo?.mode ?? "act"),
			instruction:
				"An actionable terminal command that is non-verbose that allows user to review the result of your work. For example, use `start localhost:3000` to start a locally running development server. Commands like `echo` or `cat` that merely print text or open a file are not allowed. Ensure the command is properly formatted for user's OS and does not contain any harmful instructions",
		},
		{
			name: "task_progress",
			required: false,
			dependencies: [SkycodeDefaultTool.TODO],
			instruction:
				"A checklist showing task progress with the latest status of each subtasks included previously, if any. If you are calling attempt completion, and all items in this list have been completed, they must be marked as completed in this response.",
		},
	],
}

const NATIVE_GPT_5: SkycodeToolSpec = {
	...NATIVE_NEXT_GEN,
	variant: ModelFamily.NATIVE_GPT_5,
}

export const attempt_completion_variants = [generic, GPT_5, QWEN, NATIVE_NEXT_GEN, NATIVE_GPT_5]
