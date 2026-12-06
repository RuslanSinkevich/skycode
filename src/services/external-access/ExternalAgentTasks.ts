import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"

export type AgentStatus = "running" | "queued" | "awaiting_user" | "completed" | "stopped" | "failed"
export interface AgentSnapshot {
	status: AgentStatus
	awaiting?: string
	result?: string
	resultTruncated?: boolean
	error?: string
}
export interface ExternalAgentHandle {
	sessionId: string
	taskId: string
	snapshot(): AgentSnapshot
	cancel(): Promise<void>
}
export type ExternalAgentLauncher = (prompt: string, signal: AbortSignal) => Promise<ExternalAgentHandle | undefined>
export type AgentJobStatus = AgentStatus | "awaiting_launch_approval" | "rejected" | "cancelling" | "cancelled" | "timed_out"
export interface ExternalAgentJob {
	id: string
	status: AgentJobStatus
	createdAt: number
	finishedAt?: number
	sessionId?: string
	taskId?: string
	awaiting?: string
	result?: string
	resultTruncated?: boolean
	error?: string
}

const MAX_HISTORY = 16
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000
const DEFAULT_POLL_MS = 250
type ActiveJob = {
	job: ExternalAgentJob
	controller: AbortController
	stopReason?: "cancelled" | "timed_out"
	timer?: ReturnType<typeof setTimeout>
}

export class ExternalAgentTasks {
	private readonly jobs = new Map<string, ExternalAgentJob>()
	private active?: ActiveJob
	private closed = false

	constructor(
		private readonly launch: ExternalAgentLauncher,
		private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
		private readonly pollMs = DEFAULT_POLL_MS,
	) {}

	get busy(): boolean {
		return this.active !== undefined
	}

	submit(prompt: string): ExternalAgentJob {
		if (this.closed || this.active) throw new Error("Agent unavailable or busy")
		while (this.jobs.size >= MAX_HISTORY) {
			const oldest = this.jobs.keys().next()
			if (oldest.done) break
			this.jobs.delete(oldest.value)
		}
		const job: ExternalAgentJob = { id: randomUUID(), status: "awaiting_launch_approval", createdAt: Date.now() }
		const active: ActiveJob = { job, controller: new AbortController() }
		this.jobs.set(job.id, job)
		this.active = active
		active.timer = setTimeout(() => this.requestStop(active, "timed_out"), this.timeoutMs)
		void this.execute(active, prompt)
		return { ...job }
	}

	get(id: string): ExternalAgentJob | undefined {
		const job = this.jobs.get(id)
		return job && { ...job }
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
		active.controller.abort()
	}

	private async execute(active: ActiveJob, prompt: string): Promise<void> {
		const { job, controller } = active
		const signal = controller.signal
		let handle: ExternalAgentHandle | undefined
		let unexpectedFailure = false
		try {
			handle = await this.launch(prompt, signal)
			if (!handle) {
				if (!signal.aborted) job.status = "rejected"
				return
			}
			job.sessionId = handle.sessionId
			job.taskId = handle.taskId
			while (!signal.aborted) {
				const snapshot = handle.snapshot()
				job.status = snapshot.status
				job.awaiting = snapshot.awaiting
				job.error = snapshot.error
				if (snapshot.status === "completed") {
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
						await handle.cancel()
					} catch {
						cancelled = false
					}
				}
				if (!cancelled) {
					job.status = "failed"
					job.error = "Agent cancellation failed; stop the owned task in the local Skycode window"
					job.finishedAt = Date.now()
					// Do not admit a second externally launched task while the first may still be running.
					// Hold the slot until the original handle reports a terminal state.
					while (handle) {
						try {
							const state = handle.snapshot().status
							if (state === "completed" || state === "stopped" || state === "failed") break
						} catch {
							// A failed snapshot is not proof that the task stopped.
						}
						await delay(1000)
					}
				} else if (signal.aborted) {
					job.status = active.stopReason ?? "cancelled"
					job.error = undefined
				}
			}
			job.awaiting = undefined
			job.finishedAt ??= Date.now()
			if (this.active === active) this.active = undefined
		}
	}

	dispose(): void {
		this.closed = true
		if (this.active) this.requestStop(this.active, "cancelled")
		this.jobs.clear()
	}
}
