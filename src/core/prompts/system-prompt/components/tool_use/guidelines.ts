import { TemplateEngine } from "../../templates/TemplateEngine"
import type { PromptVariant, SystemPromptContext } from "../../types"

export const TOOL_USE_GUIDELINES_TEMPLATE_TEXT = `# Tool Use Guidelines

Choose the declared tool that fits the task and provide its required parameters in the specified format. For dependent actions, wait for the actual tool result before deciding the next action. Respect approval requests; a returned tool result does not require a separate human confirmation. Never assume success, retry denied actions, or bypass permissions. If a tool fails, use the error to correct the approach or report the limitation.

Prefer the tool matching the information you need (when declared):
- Known file: read_file; known symbol in a large file: read_symbol.
- Unknown implementation: codebase_search; exact text, identifier or regex: search_files.
- File-name pattern: glob; directory structure: list_files.
- Reuse relevant results. Switch tools when additional evidence is needed; these are preferences, not restrictions.`

export async function getToolUseGuidelinesSection(_variant: PromptVariant, context: SystemPromptContext): Promise<string> {
	return new TemplateEngine().resolve(TOOL_USE_GUIDELINES_TEMPLATE_TEXT, context, {})
}
