import { ModelFamily } from "@/shared/prompts"
import { SkycodeDefaultTool } from "@/shared/tools"
import type { SkycodeToolSpec } from "../spec"

const id = SkycodeDefaultTool.READ_DIAGNOSTICS

const generic: SkycodeToolSpec = {
	variant: ModelFamily.GENERIC,
	id,
	name: "read_diagnostics",
	description:
		"Read the current editor diagnostics snapshot, if connected. Does not run a compiler, linter or tests. If unavailable, do not repeat expecting a different result; use permitted project checks or report verification not performed. An empty snapshot does not prove code compiles.",
	parameters: [
		{
			name: "paths",
			required: false,
			instruction: `Optional. Comma-separated list of file or directory paths to filter diagnostics. If not provided, returns diagnostics for all files in the workspace. Example: "src/index.ts,src/utils/"`,
			usage: "src/index.ts",
		},
	],
}

const NATIVE_GPT_5: SkycodeToolSpec = {
	variant: ModelFamily.NATIVE_GPT_5,
	id,
	name: "read_diagnostics",
	description:
		"Read current editor diagnostics if available. Does not run a compiler, linter or tests. If unavailable, use permitted project checks or report verification not performed. Empty snapshot is not proof of correctness.",
	parameters: [
		{
			name: "paths",
			required: false,
			instruction: `Optional. Comma-separated file/directory paths to filter. If empty, returns all diagnostics.`,
			usage: "src/index.ts",
		},
	],
}

const NATIVE_NEXT_GEN: SkycodeToolSpec = {
	...NATIVE_GPT_5,
	variant: ModelFamily.NATIVE_NEXT_GEN,
}

export const read_diagnostics_variants = [generic, NATIVE_NEXT_GEN, NATIVE_GPT_5]
