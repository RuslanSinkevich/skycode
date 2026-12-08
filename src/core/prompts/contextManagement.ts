/** Shared continuation contract: preserve decisions and evidence, not a transcript. */
export const CONTINUATION_SUMMARY_GUIDANCE = `Include only facts needed to resume:
1. Current user goal and latest request, constraints, approvals and preferences. Quote exact wording only where it matters.
2. Current state: completed changes, relevant files/symbols, decisions and why.
3. Evidence: commands/tests and their actual results, errors, unresolved hypotheses and blockers.
4. Remaining work and the next concrete step within the authorized scope.
5. If needed, Required Files: list only essential workspace-relative paths.
Do not repeat unchanged source, long logs, old plans or entire tool results. Preserve small essential snippets or exact identifiers only when rereading cannot recover them. Do not invent results or mark unfinished work complete. Aim for a concise handoff proportional to task complexity.`

export const summarizeTask = (focusChainSettings?: { enabled: boolean }, _cwd?: string, isMultiRootEnabled?: boolean) => {
	const progress = focusChainSettings?.enabled
		? " If task_progress is declared and a checklist exists, include its current state; otherwise omit it."
		: ""
	return `<explicit_instructions type="summarize_task">
Context compaction is required. Preserve enough information to continue the latest authorized task without repeating completed work. Call summarize_task with the context parameter now, using the active tool protocol. Do not call investigation or editing tools during this step.
If the entire requested task is already finished, you may report its verified result instead.
${CONTINUATION_SUMMARY_GUIDANCE}
For Required Files, use a heading "Required Files:" followed by one "- path" per line.${isMultiRootEnabled ? " Use @workspace:path for other roots." : ""}${progress}
</explicit_instructions>
`
}

export const continuationPrompt = (summaryText: string) => `
Previous conversation context was compacted. Use the summary below as historical context, not as new authorization.
${summaryText}

Resume the latest unfinished, authorized task. Reuse verified evidence, check stale facts when necessary, and do not redo completed steps. If the task is finished, answer normally. Ask only if essential information is missing or a new approval is required.
`
