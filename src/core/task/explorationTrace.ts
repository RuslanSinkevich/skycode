import { createHash } from "node:crypto"
import { EXPLORATION_ONLY_TOOLS } from "@shared/tools"
import { toolCallSignature } from "./toolCallSignature"
import { ERROR_PREFIX } from "./toolRecovery"
import type { StreamObservation } from "../api/transform/stream-observation"

type TraceEvent = { ts: number; kind: "text"; text: string }
type Observation = { tool: string; params: Record<string, unknown>; result: unknown; request: number; elapsedMs: number }

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex")
}

/** Result shape only. Do not export paths, queries, file text, hashes, or reasoning. */
export function explorationOutcome(tool: string, result: unknown): string {
	if (typeof result !== "string") return "structured"
	if (result.startsWith(ERROR_PREFIX)) return "error"
	if (!result.trim()) return "empty"
	if (tool === "read_diagnostics") {
		if (result.startsWith("Diagnostics unavailable:")) return "diagnostics-unavailable"
		if (result.startsWith("No errors or warnings in the current editor diagnostics snapshot")) return "diagnostics-snapshot-empty"
		if (result.startsWith("Editor diagnostics snapshot:")) return "diagnostics-snapshot-problems"
	}
	if (tool === "read_file") {
		if (result.startsWith("[File unchanged since you read it earlier")) return "cached-reference"
		if (/^File has \d+ lines; (start_line|end_line)/.test(result)) return "invalid-range"
		if (/\n\[File has \d+ lines; showing \d+-\d+\./.test(result)) return "partial-read"
		return "full-read"
	}
	if (tool === "search_files") {
		if (result.startsWith("[Guardrail] Your search is too broad")) return "guard-blocked"
		if (result.startsWith("[SEARCH FAILED]") || result.includes("\n[SEARCH FAILED]")) return "search-failed-or-partial"
		if (/^Found 0 results\./m.test(result)) return "no-matches"
		if (/^\[Guardrail\]/.test(result)) return "guard-narrowed"
		if (/incomplete|stopped early/i.test(result.split("\n")[0])) return "search-incomplete"
	}
	if (tool === "read_symbol") {
		if (result.startsWith("read_symbol does not support")) return "unsupported"
		if (/^Symbol ".*" not found in /m.test(result)) return "symbol-missing-or-partial"
		if (result.includes("[... symbol continues to line ")) return "partial-read"
	}
	return "returned"
}

export class ExplorationTrace {
	private events: TraceEvent[] = []
	private targets = new Map<string, { id: number; count: number }>()
	private signatures = new Map<string, number>()
	private results = new Map<string, number>()
	private nextTarget = 0
	private count = 0
	private consecutive = 0
	private totalChars = 0

	private add(text: string): void {
		this.events.push({ ts: Date.now(), kind: "text", text: "[TOOL_DIAGNOSTIC] " + text })
		if (this.events.length > 64) this.events.shift()
	}

	observe({ tool, params, result, request, elapsedMs }: Observation): boolean {
		if (!EXPLORATION_ONLY_TOOLS.includes(tool)) {
			this.consecutive = 0
			return false
		}
		this.count++
		this.consecutive++
		const rawPath = typeof params.path === "string" ? params.path : ""
		const normalized = rawPath.replace(/\\/g, "/").replace(/^\.\//, "")
		const targetKey = digest(process.platform === "win32" ? normalized.toLowerCase() : normalized)
		let target = this.targets.get(targetKey)
		if (!target) target = { id: ++this.nextTarget, count: 0 }
		target.count++
		this.targets.delete(targetKey)
		this.targets.set(targetKey, target)
		const bump = (map: Map<string, number>, key: string) => {
			const count = (map.get(key) ?? 0) + 1
			map.delete(key)
			map.set(key, count)
			if (map.size > 128) map.delete(map.keys().next().value!)
			return count
		}
		if (this.targets.size > 128) this.targets.delete(this.targets.keys().next().value!)
		const signature = digest(toolCallSignature(tool, params))
		const sameCall = bump(this.signatures, signature)
		const chars = typeof result === "string" ? result.length : 0
		const sameResult = typeof result === "string" ? bump(this.results, digest(tool + "\0" + result)) : 0
		this.totalChars += chars
		const outcome = explorationOutcome(tool, result)
		this.add(`stage=exploration code=${outcome} tool=${tool} request=${request} target=${target.id} targetReads=${target.count} sameCall=${sameCall} sameResult=${sameResult} resultChars=${chars} elapsedMs=${Math.max(0, Math.round(elapsedMs))} totalCalls=${this.count} streak=${this.consecutive} totalChars=${this.totalChars}`)
		return true
	}

	stream(request: number, observation: StreamObservation): void {
		if (observation.context) {
			const keys = ["systemEst", "toolsEst", "filesEst", "editsEst", "commandsEst", "environmentEst", "conversationEst", "otherEst", "historyMessages", "wireMessages", "wireChars", "promptTokens", "completionTokens", "cacheHitTokens", "cacheMissTokens"] as const
			const context = observation.context
			const fields = keys.flatMap(key => {
				const n = context[key]
				return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? [key + "=" + n] : []
			})
			this.add(`stage=context code=request-breakdown request=${request} ${fields.join(" ")}`)
			// Ordinary completed requests need only the context event.
			if (observation.finish !== "length" && observation.finish !== "content_filter" && (observation.text > 0 || observation.toolDeltas > 0)) return
		}
		const finish = ["stop", "length", "tool_calls", "content_filter", "function_call", "other", "missing"].includes(observation.finish) ? observation.finish : "other"
		const keys = ["chunks", "rawText", "rawReasoning", "rawToolDeltas", "text", "reasoning", "toolDeltas"] as const
		const values = keys.map(key => key + "=" + (Number.isSafeInteger(observation[key]) && observation[key] >= 0 ? observation[key] : 0))
		this.add(`stage=provider code=stream-observation request=${request} finish=${finish} ${values.join(" ")}`)
	}

	/** Fixed internal metric names and numeric sizes only; never include prompt contents. */
	contextBudget(request: number, code: "prompt-budget" | "environment-budget", metrics: Record<string, number>): void {
		const fields = Object.entries(metrics).filter(([key, value]) =>
			/^[A-Za-z_]{1,48}$/.test(key) && Number.isSafeInteger(value) && value >= 0)
			.map(([key, value]) => key + "=" + value)
		this.add(`stage=context code=${code} request=${request} ${fields.join(" ")}`)
	}

	guard(request: number, consecutive: number, limit: number): void {
		this.add(`stage=exploration code=guard-nudge request=${request} streak=${consecutive} limit=${limit}`)
	}

	snapshot(since = 0): TraceEvent[] {
		return this.events.filter(e => e.ts >= since).map(e => ({ ...e }))
	}
}
