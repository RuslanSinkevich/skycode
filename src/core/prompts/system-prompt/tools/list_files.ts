import { ModelFamily } from "@/shared/prompts"
import { SkycodeDefaultTool } from "@/shared/tools"
import type { SkycodeToolSpec } from "../spec"
import { TASK_PROGRESS_PARAMETER } from "../types"

const id = SkycodeDefaultTool.LIST_FILES

const generic: SkycodeToolSpec = {
	variant: ModelFamily.GENERIC,
	id,
	name: "list_files",
	description:
		"List files and directories. Default: top-level only. Set recursive=true only when a deeper tree is needed.",
	parameters: [
		{
			name: "path",
			required: true,
			instruction:
				"The path of the directory to list contents for (relative to the current working directory {{CWD}}){{MULTI_ROOT_HINT}}",
			usage: "Directory path here",
		},
		{
			name: "recursive",
			required: false,
			instruction: "Whether to list files recursively. Use true for recursive listing, false or omit for top-level only.",
			usage: "true or false (optional)",
			type: "boolean",
		},
		TASK_PROGRESS_PARAMETER,
	],
}

const NATIVE_GPT_5: SkycodeToolSpec = {
	variant: ModelFamily.NATIVE_GPT_5,
	id,
	name: "list_files",
	description:
		"List files and directories. Default: top-level only. Set recursive=true only when a deeper tree is needed.",
	parameters: [
		{
			name: "path",
			required: true,
			instruction: "The path of the directory to list contents for.",
		},
		{
			name: "recursive",
			required: false,
			instruction: "Whether to list files recursively. Use true for recursive listing, false or omit for top-level only.",
			type: "boolean",
		},
		TASK_PROGRESS_PARAMETER,
	],
}

const NATIVE_NEXT_GEN: SkycodeToolSpec = {
	...NATIVE_GPT_5,
	variant: ModelFamily.NATIVE_NEXT_GEN,
}

export const list_files_variants = [generic, NATIVE_GPT_5, NATIVE_NEXT_GEN]
