import type { PromptVariant, SystemPromptContext } from "../../types"

export async function getToolUseFormattingSection(_variant: PromptVariant, _context: SystemPromptContext): Promise<string> {
	return `# Tool Use Formatting

Use XML tags with the exact tool and parameter names. Omit optional tags unless needed. Do not wrap the call in a Markdown code fence.

<read_file>
<path>src/main.js</path>
</read_file>

Each required parameter must be inside the tool call. Use the actual value, not the example placeholder.`
}
