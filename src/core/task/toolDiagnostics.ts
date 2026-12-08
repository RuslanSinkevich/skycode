import { toolParamNames } from "@core/assistant-message"
import { toolUseNames } from "@shared/tools"

const tools = new Set<string>(toolUseNames)
const params = new Set<string>(toolParamNames)
const codes = {
	"diagnostics": ["unavailable", "snapshot-empty", "snapshot-problems", "snapshot-failed"],
	"read-cache": ["hit", "no-entry", "content-changed", "history-rewritten", "range-changed", "history-shortened", "history-deleted", "explicit-range"],
	"native-parse": ["missing-id", "missing-name", "invalid-json", "non-object", "no-arguments"],
	"validation": ["unknown-tool", "mode-restricted", "missing-param", "ownership", "permission", "match", "noop", "size", "other", "lightweight", "unavailable", "missing", "file-not-found"],
	"execution": ["completed", "exception", "result-error", "skipped-previous-rejection", "skipped-parallel"],
	"delivery": ["result-not-appended", "native-id-unmapped", "duplicate-result"],
	"recovery": ["repeated-call", "repeated-error", "hint-added", "text-only-nudge", "no-tool", "truncated-xml", "repetition-stop", "mistake-limit"],
	"provider": ["first-chunk-failed", "stream-failed"],
} as const

type Stage = keyof typeof codes
type Code<S extends Stage> = (typeof codes)[S][number]
export type DiagnosticEvent = { ts: number; kind: "text"; text: string }
export type DiagnosticFields = { tool?: string; param?: string; protocol?: "native" | "xml"; request?: number; mistakes?: number; repeat?: number }

/** Task-local bounded observations. No model text, arguments, paths, IDs, commands or credentials. */
export class ToolDiagnostics {
	private readonly events: DiagnosticEvent[] = []

	record<S extends Stage>(stage: S, code: Code<S>, fields: DiagnosticFields = {}): void {
		if (!Object.hasOwn(codes, stage) || !(codes[stage] as readonly string[]).includes(code)) return
		const parts = [`stage=${stage}`, `code=${code}`]
		if (fields.tool !== undefined) parts.push("tool=" + (tools.has(fields.tool) ? fields.tool : "unknown"))
		if (fields.param !== undefined) parts.push("param=" + (params.has(fields.param) ? fields.param : "unknown"))
		if (fields.protocol === "native" || fields.protocol === "xml") parts.push("protocol=" + fields.protocol)
		for (const key of ["request", "mistakes", "repeat"] as const) {
			const n = fields[key]
			if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) parts.push(key + "=" + n)
		}
		this.events.push({ ts: Date.now(), kind: "text", text: "[TOOL_DIAGNOSTIC] " + parts.join(" ") })
		if (this.events.length > 64) this.events.shift()
	}

	snapshot(since = 0): DiagnosticEvent[] {
		return this.events.filter(event => event.ts >= since).map(event => ({ ...event }))
	}
}
