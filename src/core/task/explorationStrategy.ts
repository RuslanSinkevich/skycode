/**
 * Soft checkpoints, independent of model family and protocol.
 * The configured exploration limit remains a reminder, not a permission boundary.
 */
export function explorationCheckpoint(streak: number, limit: number): "early" | "regular" | undefined {
	if (!Number.isFinite(limit) || limit < 1 || streak < 1) return undefined
	if (streak >= limit) return "regular"
	const early = Math.max(2, Math.ceil(limit / 2))
	if (early < limit && streak === early) return "early"
	return undefined
}

export function explorationGuidance(streak: number): string {
	return `[SESSION GUARD] ${streak} consecutive investigation calls. Decide what evidence is still missing before the next tool. If the requested change is understood, make the smallest permitted change now, then verify it. For analysis or review, continue targeted reads needed for coverage, or finish with supported findings when sufficient. Read an additional dependency only to resolve a concrete uncertainty. Reuse available results; prefer a specific symbol or line range over another full-file read. Do not invent findings, skip required verification, change files in read-only tasks, or bypass approvals.`
}
