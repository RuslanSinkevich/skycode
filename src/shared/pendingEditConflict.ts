/** Recognize only the pending-edit ownership guard; never change the tool result. */
export function getPendingEditConflictFile(message: string | undefined): string | undefined {
	const match = message?.match(
		/^(?:[^:\r\n]+: )?Cannot edit ([^\r\n]+?): \d+ pending change\(s\) there are owned by another task \(taskId: [^()\r\n]+\), not this task \(taskId: [^()\r\n]+\)\. Work on another file or ask the user to resolve the pending changes first\.$/,
	)
	return match?.[1]
}
