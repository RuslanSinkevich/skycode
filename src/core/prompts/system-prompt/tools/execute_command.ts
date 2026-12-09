import { ModelFamily } from "@/shared/prompts"
import { SkycodeDefaultTool } from "@/shared/tools"
import type { SkycodeToolSpec } from "../spec"

// [SKYCODE] Общий параметр timeout — одинаково доступен и текстовым, и native-вариантам.
// Явно заданный моделью timeout отменяет 20-секундный auto-proceed в терминале VS Code.
const TIMEOUT_PARAM = {
	name: "timeout",
	required: false,
	type: "integer" as const,
	instruction:
		"Maximum wait in seconds (positive integer). An explicit timeout disables VS Code's default 20-second auto-proceed; without it, background execution waits 120 seconds. A command reported as still running has not completed; check its returned ID with check_background_command. Set a longer timeout for long builds/tests.",
	usage: "120",
}

// [SKYCODE] Короткое пояснение для пользователя: показывается в окне разрешения команды
const EXPLANATION_PARAM = {
	name: "explanation",
	required: false,
	instruction:
		"One or two short sentences in the user's language: what the command does, what it changes (files, folders, network) and whether it can be undone. Shown to the user when they are asked to approve the command.",
	usage: "Удаляет пустую папку .cursor/rules. Изменит только её; отменить нельзя, но папка пустая.",
}

// [SKYCODE] Параметра requires_approval здесь больше нет: ExecuteCommandToolHandler его значение
// не читал (решение об аппруве принимают auto-approve настройки), зато модели на нём спотыкались —
// пропущенный параметр стоил целого хода и приближал лимит ошибок.

const GENERIC: SkycodeToolSpec = {
	variant: ModelFamily.GENERIC,
	id: SkycodeDefaultTool.BASH,
	name: "execute_command",
	description: `Run a shell command from {{CWD}}{{MULTI_ROOT_HINT}}. Use the current shell syntax and separate independent operations for review. Never substitute commands for source editing tools.`,
	parameters: [
		{
			name: "command",
			required: true,
			instruction: `The CLI command to execute. This should be valid for the current operating system. Ensure the command is properly formatted and does not contain any harmful instructions.`,
			usage: "Your command here",
		},
		EXPLANATION_PARAM,
		TIMEOUT_PARAM,
	],
}

const NATIVE_GPT_5: SkycodeToolSpec = {
	variant: ModelFamily.NATIVE_GPT_5,
	id: SkycodeDefaultTool.BASH,
	name: SkycodeDefaultTool.BASH,
	description:
		"Request to execute a CLI command on the system. Use this when you need to perform system operations or run specific commands to accomplish any step in the user's task.",
	parameters: [
		{
			name: "command",
			required: true,
			instruction:
				"The CLI command to execute. This should be valid for the current operating system. Do not use the ~ character or $HOME to refer to the home directory. Always use absolute paths. The command will be executed from the current workspace, you do not need to cd to the workspace.",
		},
		EXPLANATION_PARAM,
		TIMEOUT_PARAM,
	],
}

const NATIVE_NEXT_GEN: SkycodeToolSpec = {
	...NATIVE_GPT_5,
	variant: ModelFamily.NATIVE_NEXT_GEN,
}

const GEMINI_3: SkycodeToolSpec = {
	variant: ModelFamily.GEMINI_3,
	id: SkycodeDefaultTool.BASH,
	name: SkycodeDefaultTool.BASH,
	description:
		"Request to execute a CLI command on the system. Use this when you need to perform system operations or run specific commands to accomplish any step in the user's task. When chaining commands, use the shell operator && (not the HTML entity &amp;&amp;). If using search/grep commands, be careful to not use vague search terms that may return thousands of results. When in PLAN MODE, you may use the execute_command tool, but only in a non-destructive manner and in a way that does not alter any files.",
	parameters: [
		{
			name: "command",
			required: true,
			instruction:
				"The CLI command to execute. This should be valid for the current operating system. For command chaining, use proper shell operators like && to chain commands (e.g., 'cd path && command'). Do not use the ~ character or $HOME to refer to the home directory. Always use absolute paths. Do not run search/grep commands that may return thousands of results.",
		},
		EXPLANATION_PARAM,
		TIMEOUT_PARAM,
	],
}

export const execute_command_variants: SkycodeToolSpec[] = [GENERIC, NATIVE_GPT_5, NATIVE_NEXT_GEN, GEMINI_3]
