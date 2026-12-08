import { SkycodeDefaultTool } from "@/shared/tools"

const COMMANDS: Record<string, SkycodeDefaultTool> = {
	summarize_task: SkycodeDefaultTool.SUMMARIZE_TASK,
	condense: SkycodeDefaultTool.CONDENSE,
	new_task: SkycodeDefaultTool.NEW_TASK,
	"deep-planning": SkycodeDefaultTool.NEW_TASK,
	new_rule: SkycodeDefaultTool.NEW_RULE,
}
const workflowNames = new Set(Object.values(COMMANDS))
type Message = { role: string; content: unknown }

function textBlocks(content: unknown): string[] {
	if (typeof content === "string") return [content]
	if (!Array.isArray(content)) return []
	return content.flatMap(block => block?.type === "text" && typeof block.text === "string" ? [block.text]
		: block?.type === "tool_result" ? textBlocks(block.content) : [])
}

/** Only generated, leading workflow instructions activate extra declarations. */
export function getRequestedWorkflowTools(messages: readonly Message[]): SkycodeDefaultTool[] {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]
		const texts = textBlocks(message.content)
		if (message.role === "assistant") {
			// Once a workflow tool was called, do not keep advertising the old command.
			if (Array.isArray(message.content) && message.content.some(block => block?.type === "tool_use" && workflowNames.has(block.name))) return []
			if (texts.some(text => [...workflowNames].some(name => text.includes("</" + name + ">")))) return []
			continue
		}
		if (message.role !== "user") continue
		for (const text of texts) {
			const match = text.match(/^<explicit_instructions type="([^"]+)">/)
			const tool = match ? COMMANDS[match[1]] : undefined
			if (!tool) continue
			if (tool === SkycodeDefaultTool.SUMMARIZE_TASK || /<\/(?:task|feedback|answer|user_message)>\s*$/.test(text.trim())) return [tool]
		}
		// A fresh task without a workflow command supersedes previous instructions.
		if (texts.some(text => /^\s*<task>/.test(text))) return []
	}
	return []
}
