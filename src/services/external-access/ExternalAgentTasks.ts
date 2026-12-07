import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"

export type AgentStatus = "running" | "queued" | "awaiting_user" | "completed" | "stopped" | "failed"
export interface AgentSnapshot {
	status: AgentStatus
	awaiting?: string
	result?: string
	resultTruncated?: boolean
	error?: string
	progress?: { kind: string; timestamp: number }
}
export interface AgentApproval {
	id: string
	type: string
	requiredApprover: "local_user" | "external_controller"
	canApprove: boolean
	reason: string
	detail?: string
}
export interface AgentDiagnosticMessage { ts: number; kind: string; text: string }
export interface ExternalAgentHandle {
	sessionId: string
	taskId: string
	snapshot(): AgentSnapshot
	diagnostics?(): AgentDiagnosticMessage[]
	cancel(): Promise<void>
	getApproval?(): AgentApproval | undefined
	decideApproval?(id: string, decision: "approve" | "reject"): boolean
	canContinue?(): boolean
	continue?(prompt: string, signal: AbortSignal): Promise<ExternalAgentHandle | undefined>
}
export type ExternalAgentLauncher = (prompt: string, signal: AbortSignal) => Promise<ExternalAgentHandle | undefined>
export type AgentJobStatus = AgentStatus | "awaiting_launch_approval" | "rejected" | "cancelling" | "cancelled" | "timed_out"
export interface ExternalAgentJob {
	id: string
	status: AgentJobStatus
	approval?: AgentApproval
	createdAt: number
	finishedAt?: number
	sessionId?: string
	taskId?: string
	awaiting?: string
	result?: string
	resultTruncated?: boolean
	error?: string
}

export interface AgentEvent {
	sequence: number
	at: number
	status: AgentJobStatus
	awaiting?: string
	kind?: string
}
type SessionReceipt = { handle: ExternalAgentHandle; jobId: string }
const MAX_HISTORY = 16
const MAX_EVENTS = 64
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000
const DEFAULT_POLL_MS = 250
type ActiveJob = {
	job: ExternalAgentJob
	controller: AbortController
	handle?: ExternalAgentHandle
	stopReason?: "cancelled" | "timed_out"
	timer?: ReturnType<typeof setTimeout>
}

export class ExternalAgentTasks {
	private readonly jobs = new Map<string, ExternalAgentJob>()
	private active?: ActiveJob
	private quarantine?: ExternalAgentHandle
	private readonly sessions = new Map<string, SessionReceipt>()
	private readonly events = new Map<string, AgentEvent[]>()
	private readonly diagnosticMessages = new Map<string, AgentDiagnosticMessage[]>()
	private readonly lastProgress = new Map<string, number>()
	private closed = false

	constructor(
		private readonly launch: ExternalAgentLauncher,
		private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
		private readonly pollMs = DEFAULT_POLL_MS,
		private readonly requiresApproval = true,
		private readonly cleanupTimeoutMs = 5000,
		private readonly captureDiagnostics = false,
	) {}

	get busy(): boolean {
		if (this.active) return true
		if (this.quarantine) {
			try {
				const state = this.quarantine.snapshot().status
				if (state === "completed" || state === "stopped" || state === "failed") this.quarantine = undefined
			} catch {
				// Failed observation is not proof of termination.
			}
		}
		return this.quarantine !== undefined
	}

	listSessions() {
		return Array.from(this.sessions, ([sessionId, receipt]) => ({
			sessionId,
			taskId: receipt.handle.taskId,
			lastJobId: receipt.jobId,
			continuable: !this.closed && !this.busy && this.canContinue(receipt.handle),
		}))
	}

	private canContinue(handle: ExternalAgentHandle): boolean {
		try { return !!handle.continue && handle.canContinue?.() === true } catch { return false }
	}

	getEvents(id: string): AgentEvent[] | undefined {
		return this.events.get(id)?.map((event) => ({ ...event }))
	}

	getDiagnostics(id: string): AgentDiagnosticMessage[] | undefined {
		if (!this.captureDiagnostics || !this.jobs.has(id)) return undefined
		return this.diagnosticMessages.get(id)?.map((message) => ({ ...message })) ?? []
	}

	private record(job: ExternalAgentJob, progress?: AgentSnapshot["progress"]): void {
		const events = this.events.get(job.id)
		if (!events) return
		const last = events.at(-1)
		const fresh = progress && this.lastProgress.get(job.id) !== progress.timestamp
		if (fresh) this.lastProgress.set(job.id, progress.timestamp)
		if (last && last.status === job.status && last.awaiting === job.awaiting && !fresh) return
		events.push({ sequence: (last?.sequence ?? 0) + 1, at: Date.now(), status: job.status,
			awaiting: job.awaiting, kind: fresh ? progress.kind : undefined })
		if (events.length > MAX_EVENTS) events.shift()
	}

	submit(prompt: string, sessionId?: string): ExternalAgentJob {
		if (this.closed || this.busy) throw new Error("Agent unavailable or busy")
		const prior = sessionId === undefined ? undefined : this.sessions.get(sessionId)
		if (sessionId !== undefined && (!prior || !this.canContinue(prior.handle))) throw new Error("Session is not continuable")
		while (this.jobs.size >= MAX_HISTORY) {
			const oldest = this.jobs.keys().next()
			if (oldest.done) break
			this.jobs.delete(oldest.value)
			this.events.delete(oldest.value)
			this.lastProgress.delete(oldest.value)
			this.diagnosticMessages.delete(oldest.value)
		}
		const job: ExternalAgentJob = { id: randomUUID(), status: this.requiresApproval ? "awaiting_launch_approval" : "queued", createdAt: Date.now() }
		const active: ActiveJob = { job, controller: new AbortController() }
		this.jobs.set(job.id, job)
		this.events.set(job.id, [])
		this.record(job)
		this.active = active
		active.timer = setTimeout(() => this.requestStop(active, "timed_out"), this.timeoutMs)
		void this.execute(active, prompt, prior?.handle)
		return { ...job }
	}

	get(id: string): ExternalAgentJob | undefined {
		const job = this.jobs.get(id)
		const active = this.active
		const approval = !this.closed && active?.job.id === id && !active.controller.signal.aborted ? active.handle?.getApproval?.() : undefined
		return job && { ...job, approval }
	}

	decideApproval(jobId: string, approvalId: string, decision: "approve" | "reject"): boolean {
		const active = this.active
		if (this.closed || active?.job.id !== jobId || active.controller.signal.aborted) return false
		if (!active.handle?.decideApproval?.(approvalId, decision)) return false
		active.job.status = "running"
		active.job.awaiting = undefined
		this.record(active.job, { kind: "approval_" + decision, timestamp: Date.now() })
		return true
	}

	cancel(id: string): ExternalAgentJob | undefined {
		const active = this.active
		if (active?.job.id === id) this.requestStop(active, "cancelled")
		return this.get(id)
	}

	private requestStop(active: ActiveJob, reason: "cancelled" | "timed_out"): void {
		if (this.active !== active || active.controller.signal.aborted || active.job.finishedAt !== undefined) return
		active.stopReason = reason
		active.job.status = "cancelling"
		active.job.awaiting = undefined
		this.record(active.job)
		active.controller.abort()
	}

	private async execute(active: ActiveJob, prompt: string, previous?: ExternalAgentHandle): Promise<void> {
		const { job, controller } = active
		const signal = controller.signal
		let handle: ExternalAgentHandle | undefined
		let unexpectedFailure = false
		try {
			handle = previous ? await previous.continue!(prompt, signal) : await this.launch(prompt, signal)
			if (!handle) {
				if (!signal.aborted) job.status = "rejected"
				return
			}
			active.handle = handle
			job.sessionId = handle.sessionId
			job.taskId = handle.taskId
			while (!signal.aborted) {
				const snapshot = handle.snapshot()
				if (this.captureDiagnostics && handle.diagnostics) {
					try { this.diagnosticMessages.set(job.id, handle.diagnostics().slice(-32)) } catch { /* Observation is best effort. */ }
				}
				job.status = snapshot.status
				job.awaiting = snapshot.awaiting
				job.error = snapshot.error
				this.record(job, snapshot.progress)
				if (snapshot.status === "completed") {
					if (this.canContinue(handle)) {
						this.sessions.delete(handle.sessionId)
						this.sessions.set(handle.sessionId, { handle, jobId: job.id })
						while (this.sessions.size > MAX_HISTORY) {
							const oldest = this.sessions.keys().next()
							if (oldest.done) break
							this.sessions.delete(oldest.value)
						}
					}
					job.result = snapshot.result
					job.resultTruncated = snapshot.resultTruncated
					return
				}
				if (snapshot.status === "stopped" || snapshot.status === "failed") return
				await delay(this.pollMs, undefined, { signal })
			}
		} catch {
			if (!signal.aborted) {
				unexpectedFailure = true
				job.status = "failed"
				job.error = "Agent launch or status failed; inspect the local Skycode window"
			}
		} finally {
			if (active.timer) clearTimeout(active.timer)
			if (signal.aborted || unexpectedFailure) {
				let cancelled = true
				if (handle) {
					try {
						const cleanup = new AbortController()
						try {
							await Promise.race([
								handle.cancel(),
								delay(this.cleanupTimeoutMs, undefined, { signal: cleanup.signal }).then(() => { throw new Error("Cancellation deadline") }),
							])
						} finally { cleanup.abort() }
					} catch {
						cancelled = false
					}
				}
				if (!cancelled) {
					job.status = "failed"
					job.error = "Agent cancellation failed; stop the owned task in the local Skycode window"
					job.finishedAt = Date.now()
					// Fail closed without an infinite polling loop. A later busy check
					// releases the quarantined handle only after a terminal observation.
					this.quarantine = handle
				} else if (signal.aborted) {
					job.status = active.stopReason ?? "cancelled"
					job.error = undefined
				}
			}
			job.awaiting = undefined
			job.finishedAt ??= Date.now()
			this.record(job)
			if (this.active === active) this.active = undefined
		}
	}

	dispose(): void {
		this.closed = true
		if (this.active) this.requestStop(this.active, "cancelled")
		this.jobs.clear()
		this.sessions.clear()
		this.events.clear()
		this.lastProgress.clear()
		this.diagnosticMessages.clear()
	}
}
