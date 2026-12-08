import { ModelFamily } from "@/shared/prompts"
import { SkycodeDefaultTool } from "@/shared/tools"
import type { SkycodeToolSpec } from "../spec"
import { SystemPromptContext, TASK_PROGRESS_PARAMETER } from "../types"

const id = SkycodeDefaultTool.FILE_EDIT


const getOpenOrVisibleTabPaths = (context: SystemPromptContext) => {
	return [...(context.editorTabs?.open ?? []), ...(context.editorTabs?.visible ?? [])]
}

const shouldIncludeNotebookInstructions = (context: SystemPromptContext) => {
	return getOpenOrVisibleTabPaths(context).some((p) => p.endsWith(".ipynb"))
}

const BASE_DIFF_INSTRUCTIONS = `One or more blocks with these exact markers:
------- SEARCH
[exact existing lines]
=======
[new lines]
+++++++ REPLACE

- Match complete lines exactly, including whitespace, comments and indentation.
- Each block replaces its first match; use enough surrounding lines to make the match unique.
- Put blocks in file order. Prefer small related edits over large unchanged ranges.
- To delete, leave REPLACE empty; do not insert deletion comments. To move, delete then insert.
- Include all three markers for every block; never truncate a line.`

const NOTEBOOK_INSTRUCTIONS = `
	5. For Jupyter Notebook (.ipynb) files:
		* Match the exact JSON structure including quotes, commas, and \\n characters
		* Each line in "source" array (except last) must end with "\\n"
		* Each source line is a separate JSON string in the array
		* Example SEARCH block for notebook:
			------- SEARCH
			"source": [
				"x = 10\\n",
				"print(x)"
			]
			=======
			"source": [
				"x = 100\\n",
				"print(x)"
			]
			+++++++ REPLACE`

const diffInstruction = (context: SystemPromptContext) => {
	return shouldIncludeNotebookInstructions(context) ? BASE_DIFF_INSTRUCTIONS + NOTEBOOK_INSTRUCTIONS : BASE_DIFF_INSTRUCTIONS
}

const generic: SkycodeToolSpec = {
	variant: ModelFamily.GENERIC,
	id,
	name: "replace_in_file",
	description:
		"Make targeted changes to an existing file using exact SEARCH/REPLACE blocks.",
	// Hide when simplified edit tools are enabled (for weaker models)
	contextRequirements: (context) => context.useSimplifiedEditTools !== true,
	parameters: [
		{
			name: "path",
			required: true,
			instruction: `The path of the file to modify (relative to the current working directory {{CWD}})`,
			usage: "File path here",
		},
		{
			name: "diff",
			required: true,
			instruction: diffInstruction,
			usage: "Search and replace blocks here",
		},
		TASK_PROGRESS_PARAMETER,
	],
}

const NATIVE_NEXT_GEN: SkycodeToolSpec = {
	variant: ModelFamily.NATIVE_NEXT_GEN,
	id,
	name: "replace_in_file",
	description:
		"[IMPORTANT: Always output the absolutePath first] Make targeted changes to an existing file using exact SEARCH/REPLACE blocks.",
	// Hide when simplified edit tools are enabled (for weaker models)
	contextRequirements: (context) => context.useSimplifiedEditTools !== true,
	parameters: [
		{
			name: "absolutePath",
			required: true,
			instruction: "The absolute path to the file to write to.",
		},
		{
			name: "diff",
			required: true,
			instruction: diffInstruction,
		},
		TASK_PROGRESS_PARAMETER,
	],
}

const NATIVE_GPT_5: SkycodeToolSpec = {
	...NATIVE_NEXT_GEN,
	variant: ModelFamily.NATIVE_GPT_5,
	// Hide when simplified edit tools are enabled (for weaker models)
	contextRequirements: (context) => context.useSimplifiedEditTools !== true,
}

export const replace_in_file_variants = [generic, NATIVE_NEXT_GEN, NATIVE_GPT_5]
