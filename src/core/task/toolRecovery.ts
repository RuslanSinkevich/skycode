export const ERROR_PREFIX = "The tool execution failed with the following error:"
const MAX_RECENT_FAILURES = 16
export type RecoveryKind = "other" | "ownership" | "lightweight" | "unavailable" | "permission" | "missing" | "noop" | "match" | "size" | "file-not-found"

/** Task-local, bounded feedback. Never changes tool permissions or executes a retry. */
export class ToolRecoveryTracker {
	private failures = new Map<string, number>()

	enrich(result: string, tool: string, target: string, lightweight = false, observed?: (kind: RecoveryKind, count: number) => void): string {
		if (!result.startsWith(ERROR_PREFIX)) {
			// A successful call with the same tool/target ends that failure streak.
			const prefix = tool + "\0" + target.slice(0, 512) + "\0"
			for (const key of this.failures.keys()) if (key.startsWith(prefix)) this.failures.delete(key)
			return result
		}

		const error = result.slice(0, 4000).toLowerCase()
		let kind: RecoveryKind = "other"
		let hint = "Inspect the exact error and change the next action. Do not resend identical arguments. If the work is already complete, finish; otherwise report the remaining blocker honestly."
		if (/owned by another task|owned by a task-less edit|another file edit is in progress/.test(error)) {
			kind = "ownership"
			hint = "Do not try another writer, terminal command, or owner ID to bypass this guard. Work on an independent file, or report that this file must be released by its owner."
		} else if (/not available in lightweight mode/.test(error)) {
			kind = "lightweight"
			hint = "Use the currently offered lightweight tools: replace_text(path, query, replace) for an exact unique replacement, delete_block(path, query) for removal. Do not use blocked tools."
		} else if (/not available in|недоступен в режиме|unknown or unavailable tool/.test(error)) {
			kind = "unavailable"
			hint = "Use only tools and parameter schemas supplied for this request and mode. Do not invent a tool, change mode, or bypass restrictions."
		} else if (/permission|denied|blocked by|skycodeignore|forbidden|eacces/.test(error)) {
			kind = "permission"
			hint = "Respect the access restriction. Continue on an allowed independent target, or explain the blocker. Do not retry via a different tool to evade it."
		} else if (/missing value for required parameter|missing required parameter/.test(error)) {
			kind = "missing"
			hint = "Check the current tool schema and include every required argument in one complete call. Use the actual tool protocol, not a description of the call."
		} else if (/no changes were made|identical to the original/.test(error)) {
			kind = "noop"
			hint = "Read the relevant current lines. If the intended change is already present, do not edit again; continue with verification or completion."
		} else if (/file not found|no such file or directory/.test(error)) {
			// Only a genuinely missing file. SEARCH/REPLACE "not found in the file" is a match problem, handled below.
			kind = "file-not-found"
			hint = "This path does not resolve to an existing file. Confirm the real location first (list_files, glob or search_files) and then use a path that exists; do not resend the same path unchanged. If the file is expected to be absent, create it or report the missing prerequisite."
		} else if (/search\/replace|search block|could not find.*match|no match|ambiguous|multiple matches|not found in the file/.test(error)) {
			kind = "match"
			hint = "Re-read only the affected lines, including whitespace, and choose a short unique match. " + (lightweight ? "Use replace_text or delete_block if offered." : "Use one small SEARCH/REPLACE block or replace_text if offered.") + " Do not repeat an unchanged patch or rewrite the entire file."
		} else if (/syntax validation failed|syntax error|too many changes|truncated/.test(error)) {
			kind = "size"
			hint = "Reduce the edit to one small syntactically complete change. Check the latest file contents before retrying."
		}
		const key = tool + "\0" + target.slice(0, 512) + "\0" + kind
		const count = (this.failures.get(key) ?? 0) + 1
		this.failures.delete(key)
		this.failures.set(key, count)
		while (this.failures.size > MAX_RECENT_FAILURES) this.failures.delete(this.failures.keys().next().value!)
		observed?.(kind, count)
		return result + "\n\n[RECOVERY] " + hint + (count >= 2
			? " This failure has repeated. Stop repeating this approach. Take one different permitted action, or finish with an explicit partial result and blocker."
			: "")
	}
}
