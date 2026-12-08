import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"

export type AgentStatus = "running" | "queued" | "awaiting_user" | "completed" | "stopped" | "failed"
export interface AgentContextUsage {
	source: "last-reported-request"
	requestTimestamp: number
	tokensUsed: number
	contextWindow: number
	autoCompactThresholdTokens: number
}
export interface AgentSnapshot {
	status: AgentStatus
	awaiting?: string
	result?: string
	resultTruncated?: boolean
	error?: string
	/** Internal request to stop a failed owned task; not exported in the job DTO. */
	cleanupRequired?: boolean
	progress?: { kind: string; timestamp: number }
	contextUsage?: AgentContextUsage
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
	/** [SKYCODE] Закрыть завершённую сессию: owned-вкладка удаляется, история задачи остаётся. */
	close?(): Promise<void>
	/** [SKYCODE]false — задачу уже заменили или её вкладку закрыли, владение потеряно. */
	isOwned?(): boolean
}
export type ExternalAgentLauncher = (prompt: string, signal: AbortSignal) => Promise<ExternalAgentHandle | undefined>
export type AgentJobStatus = AgentStatus | "awaiting_launch_approval" | "rejected" | "cancelling" | "cancelled" | "timed_out"
export interface ExternalAgentJob {
	contextUsage?: AgentContextUsage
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
	priorSessionId?: string
	job: ExternalAgentJob
	controller: AbortController
	handle?: ExternalAgentHandle
	stopReason?: "cancelled" | "timed_out"
	timer?: ReturnType<typeof setTimeout>
}

export class ExternalAgentTasks {
	private readonly jobs = new Map<string, ExternalAgentJob>()
	private readonly active = new Map<string, ActiveJob>()
	private readonly quarantine = new Map<string, ExternalAgentHandle>()
	private readonly sessions = new Map<string, SessionReceipt>()
	private readonly events = new Map<string, AgentEvent[]>()
	private readonly diagnosticMessages = new Map<string, AgentDiagnosticMessage[]>()
	private readonly lastProgress = new Map<string, number>()
	private closed = false
	/** [SKYCODE] Идёт закрытие сессий: запускать/продолжать задачи нельзя. */
	private closing = false

	constructor(
		private readonly launch: ExternalAgentLauncher,
		private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
		private readonly pollMs = DEFAULT_POLL_MS,
		private readonly requiresApproval = true,
		private readonly cleanupTimeoutMs = 5000,
		private readonly captureDiagnostics = false,
		private readonly maxActiveJobs = 1,
	) {
		if (!Number.isInteger(maxActiveJobs) || maxActiveJobs < 1 || maxActiveJobs > 3 || (requiresApproval && maxActiveJobs !== 1)) {
			throw new RangeError("External agent limit must be 1..3; local launch approval requires 1")
		}
	}

	private pruneQuarantine(): void {
		for (const [id, handle] of this.quarantine) {
			try {
				const state = handle.snapshot().status
				if (state === "completed" || state === "stopped" || state === "failed") this.quarantine.delete(id)
			} catch { /* Failed observation is not proof of termination. */ }
		}
	}

	get busy(): boolean {
		this.pruneQuarantine()
		return this.active.size > 0 || this.closing || this.quarantine.size > 0
	}

	private get canSubmit(): boolean {
		this.pruneQuarantine()
		return !this.closed && !this.closing && this.quarantine.size === 0 && this.active.size < this.maxActiveJobs
	}

	private isReserved(sessionId: string): boolean {
		return Array.from(this.active.values()).some(active => active.priorSessionId === sessionId || active.handle?.sessionId === sessionId)
	}

	private get reservedSessionCount(): number {
		let count = this.sessions.size
		for (const active of this.active.values()) {
			const id = active.handle?.sessionId ?? active.priorSessionId
			if (!id || !this.sessions.has(id)) count++
		}
		return count
	}

	listSessions() {
		this.pruneClosedSessions()
		return Array.from(this.sessions, ([sessionId, receipt]) => ({
			sessionId,
			taskId: receipt.handle.taskId,
			lastJobId: receipt.jobId,
			continuable: this.canSubmit && !this.isReserved(sessionId) && this.canContinue(receipt.handle),
			closable: !this.closed && !this.busy && this.isCloseable(receipt.handle),
		}))
	}

	private canContinue(handle: ExternalAgentHandle): boolean {
		try { return !!handle.continue && handle.canContinue?.() === true } catch { return false }
	}

	private isCloseable(handle: ExternalAgentHandle): boolean {
		return !!handle.close && this.canContinue(handle)
	}

	/**
	 * [SKYCODE] Убираем только те receipts, чьё владение точно потеряно (isOwned() === false).
	 * Исключение из isOwned — не доказательство закрытия, receipt остаётся.
	 */
	private pruneClosedSessions(): void {
		for (const [sessionId, receipt] of Array.from(this.sessions)) {
			let lost = false
			try {
				lost = receipt.handle.isOwned?.() === false
			} catch {
				lost = false
			}
			if (lost) this.sessions.delete(sessionId)
		}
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
		if (!this.canSubmit) throw new Error("Agent unavailable or busy")
		this.pruneClosedSessions()
		const prior = sessionId === undefined ? undefined : this.sessions.get(sessionId)
		if (sessionId !== undefined && (!prior || this.isReserved(sessionId) || !this.canContinue(prior.handle))) throw new Error("Session is not continuable")
		// [SKYCODE] Живые завершённые сессии не вытесняем: вместо этого просим закрыть.
		if (sessionId === undefined && this.reservedSessionCount >= MAX_HISTORY) throw new Error("Close completed sessions before starting a new task")
		while (this.jobs.size >= MAX_HISTORY) {
			const oldest = Array.from(this.jobs.keys()).find(id => !this.active.has(id))
			if (oldest === undefined) throw new Error("Agent job history is full")
			this.jobs.delete(oldest)
			this.events.delete(oldest)
			this.lastProgress.delete(oldest)
			this.diagnosticMessages.delete(oldest)
		}
		const job: ExternalAgentJob = { id: randomUUID(), status: this.requiresApproval ? "awaiting_launch_approval" : "queued", createdAt: Date.now() }
		const active: ActiveJob = { job, priorSessionId: sessionId, controller: new AbortController() }
		this.jobs.set(job.id, job)
		this.events.set(job.id, [])
		this.record(job)
		this.active.set(job.id, active)
		active.timer = setTimeout(() => this.requestStop(active, "timed_out"), this.timeoutMs)
		void this.execute(active, prompt, prior?.handle)
		return { ...job }
	}

	get(id: string): ExternalAgentJob | undefined {
		const job = this.jobs.get(id)
		const active = this.active.get(id)
		const approval = !this.closed && active && !active.controller.signal.aborted ? active.handle?.getApproval?.() : undefined
		return job && { ...job, approval, contextUsage: job.contextUsage && { ...job.contextUsage } }
	}

	decideApproval(jobId: string, approvalId: string, decision: "approve" | "reject"): boolean {
		const active = this.active.get(jobId)
		if (this.closed || !active || active.controller.signal.aborted) return false
		if (!active.handle?.decideApproval?.(approvalId, decision)) return false
		active.job.status = "running"
		active.job.awaiting = undefined
		this.record(active.job, { kind: "approval_" + decision, timestamp: Date.now() })
		return true
	}

	cancel(id: string): ExternalAgentJob | undefined {
		const active = this.active.get(id)
		if (active) this.requestStop(active, "cancelled")
		return this.get(id)
	}

	private requestStop(active: ActiveJob, reason: "cancelled" | "timed_out"): void {
		if (this.active.get(active.job.id) !== active || active.controller.signal.aborted || active.job.finishedAt !== undefined) return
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
			// [SKYCODE] Продолжение реально получилось — старый receipt больше не нужен. При отказе запуска он остаётся.
			if (previous) this.sessions.delete(previous.sessionId)
			active.handle = handle
			job.sessionId = handle.sessionId
			job.taskId = handle.taskId
			while (!signal.aborted) {
				const snapshot = handle.snapshot()
				if (this.captureDiagnostics && handle.diagnostics) {
					try {
						const messages = handle.diagnostics().slice(-32)
						// Ownership can disappear during failure cleanup; preserve the last observed diagnostics.
						if (messages.length || !this.diagnosticMessages.has(job.id)) this.diagnosticMessages.set(job.id, messages)
					} catch { /* Observation is best effort. */ }
				}
				if (this.captureDiagnostics) job.contextUsage = snapshot.contextUsage && { ...snapshot.contextUsage }
				job.status = snapshot.status
				job.awaiting = snapshot.awaiting
				job.error = snapshot.error
				this.record(job, snapshot.progress)
				if (snapshot.status === "completed") {
					if (this.canContinue(handle) || !!handle.close) {
						this.sessions.delete(handle.sessionId)
						this.sessions.set(handle.sessionId, { handle, jobId: job.id })
					}
					job.result = snapshot.result
					job.resultTruncated = snapshot.resultTruncated
					return
				}
				if (snapshot.status === "stopped" || snapshot.status === "failed") {
					unexpectedFailure = snapshot.cleanupRequired === true
					return
				}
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
					if (handle) this.quarantine.set(job.id, handle)
				} else if (signal.aborted) {
					job.status = active.stopReason ?? "cancelled"
					job.error = undefined
				}
			}
			job.awaiting = undefined
			job.finishedAt ??= Date.now()
			this.record(job)
			this.active.delete(job.id)
		}
	}

	/** [SKYCODE] Закрывает одну завершённую сессию: owned-вкладка удаляется, история задачи остаётся. */
	async closeSession(sessionId: string): Promise<{ closed: string }> {
		if (this.closed || this.busy) throw new Error("Agent unavailable or busy")
		const receipt = this.sessions.get(sessionId)
		if (!receipt || !this.isCloseable(receipt.handle)) throw new Error("Session is not closeable")
		this.closing = true
		try {
			await receipt.handle.close!()
			// [SKYCODE] receipt снимаем только после успешного закрытия.
			this.sessions.delete(sessionId)
		} finally {
			this.closing = false
		}
		return { closed: sessionId }
	}

	/** [SKYCODE] Закрывает все closeable сессии. Один lock на всю операцию; jobs/events/diagnostics не трогаем. */
	async closeCompletedSessions(): Promise<{ closed: string[]; skipped: string[]; failed: string[] }> {
		if (this.closed || this.busy) throw new Error("Agent unavailable or busy")
		this.pruneClosedSessions()
		const closed: string[] = []
		const skipped: string[] = []
		const failed: string[] = []
		this.closing = true
		try {
			for (const [sessionId, receipt] of Array.from(this.sessions)) {
				if (!this.isCloseable(receipt.handle)) {
					skipped.push(sessionId)
					continue
				}
				try {
					await receipt.handle.close!()
					this.sessions.delete(sessionId)
					closed.push(sessionId)
				} catch {
					// [SKYCODE] Наружу только факт неудачи: деталей локального окна клиенту не отдаём.
					failed.push(sessionId)
				}
			}
		} finally {
			this.closing = false
		}
		return { closed, skipped, failed }
	}

	dispose(): void {
		this.closed = true
		for (const active of this.active.values()) this.requestStop(active, "cancelled")
		this.jobs.clear()
		this.sessions.clear()
		this.events.clear()
		this.lastProgress.clear()
		this.diagnosticMessages.clear()
	}
}
