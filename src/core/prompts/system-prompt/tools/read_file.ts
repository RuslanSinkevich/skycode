import { ModelFamily } from "@/shared/prompts"
import { SkycodeDefaultTool } from "@/shared/tools"
import type { SkycodeToolSpec } from "../spec"
import { TASK_PROGRESS_PARAMETER } from "../types"

const id = SkycodeDefaultTool.FILE_READ

const generic: SkycodeToolSpec = {
	variant: ModelFamily.GENERIC,
	id,
	name: "read_file",
	description:
		"Read a file (not a directory); extracts text from PDF/DOCX. Use line ranges for large files or read_symbol for specific definitions. Other binary files may not be readable.",
	parameters: [
		{
			name: "path",
			required: true,
			instruction: `The path of the file to read (relative to the current working directory {{CWD}}){{MULTI_ROOT_HINT}}`,
			usage: "File path here",
		},
		{
			name: "start_line",
			required: false,
			instruction: "First line to read (1-based, inclusive). Without start_line/end_line, files longer than 2000 lines are cut at line 2000.",
			usage: "Line number (optional)",
		},
		{
			name: "end_line",
			required: false,
			instruction: "Last line to read (1-based, inclusive). At most 2000 lines are returned per call.",
			usage: "Line number (optional)",
		},
		TASK_PROGRESS_PARAMETER,
	],
}

const NATIVE_GPT_5: SkycodeToolSpec = {
	variant: ModelFamily.NATIVE_GPT_5,
	id,
	name: "read_file",
	description:
		"Read a file (not a directory); extracts text from PDF/DOCX. Use line ranges for large files or read_symbol for specific definitions. Other binary files may not be readable.",
	parameters: [
		{
			name: "path",
			required: true,
			instruction: `The path of the file to read (relative to the current working directory {{CWD}}){{MULTI_ROOT_HINT}}`,
			usage: "File path here",
		},
		{
			name: "start_line",
			required: false,
			instruction: "First line to read (1-based, inclusive). Without start_line/end_line, files longer than 2000 lines are cut at line 2000.",
			usage: "Line number (optional)",
		},
		{
			name: "end_line",
			required: false,
			instruction: "Last line to read (1-based, inclusive). At most 2000 lines are returned per call.",
			usage: "Line number (optional)",
		},
		TASK_PROGRESS_PARAMETER,
	],
}

const NATIVE_NEXT_GEN: SkycodeToolSpec = {
	...NATIVE_GPT_5,
	variant: ModelFamily.NATIVE_NEXT_GEN,
}

export const read_file_variants = [generic, NATIVE_NEXT_GEN, NATIVE_GPT_5]
