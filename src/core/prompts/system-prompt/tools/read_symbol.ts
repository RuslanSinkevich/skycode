import { ModelFamily } from "@/shared/prompts"
import { SkycodeDefaultTool } from "@/shared/tools"
import type { SkycodeToolSpec } from "../spec"
import { TASK_PROGRESS_PARAMETER } from "../types"

const id = SkycodeDefaultTool.READ_SYMBOL

// [SKYCODE] Чтение одной функции/метода/класса по имени вместо всего файла
const DESCRIPTION =
	"Read functions/methods/classes by name from a file (with line numbers, up to 400 lines per definition). Prefer this for specific symbols in large files. If the symbol is missing, unsupported or truncated, follow the returned hints and use search_files or read_file ranges as needed. Use list_code_definition_names on the containing directory to discover definitions."

const PARAMETERS: SkycodeToolSpec["parameters"] = [
	{
		name: "path",
		required: true,
		instruction: `The path of the file (relative to the current working directory {{CWD}}){{MULTI_ROOT_HINT}}`,
		usage: "File path here",
	},
	{
		name: "symbol",
		required: true,
		instruction: "Name of the function, method or class, e.g. SaveDocument or ClassName.MethodName. Several names may be given comma-separated (up to 5).",
		usage: "Symbol name here",
	},
	TASK_PROGRESS_PARAMETER,
]

const generic: SkycodeToolSpec = {
	variant: ModelFamily.GENERIC,
	id,
	name: "read_symbol",
	description: DESCRIPTION,
	parameters: PARAMETERS,
}

const NATIVE_GPT_5: SkycodeToolSpec = {
	variant: ModelFamily.NATIVE_GPT_5,
	id,
	name: "read_symbol",
	description: DESCRIPTION,
	parameters: PARAMETERS,
}

const NATIVE_NEXT_GEN: SkycodeToolSpec = {
	...NATIVE_GPT_5,
	variant: ModelFamily.NATIVE_NEXT_GEN,
}

export const read_symbol_variants = [generic, NATIVE_NEXT_GEN, NATIVE_GPT_5]
