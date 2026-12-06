import { randomUUID } from "node:crypto"

export interface ExternalAnalysisRunner {
	model: string
	stream(prompt: string): AsyncIterable<string>
	abort(): void | Promise<void>
}

export type AnalysisTaskStatus = "running" | "completed" | "failed" | "cancelled" | "timed_out"

export interface AnalysisTask {
	id: string
	model: string
	status: AnalysisTaskStatus
	createdAt: number
	finishedAt?: number
	result?: string
	error?: string
}

const MAX_HISTORY = 32
const MAX_RESULT_BYTES = 128 * 1024
const TASK_TIMEOUT_MS = 5 * 60 * 1000

export class ExternalAnalysisTasks {
	private readonly jobs = new Map<string, AnalysisTask>()
	private active?: { job: AnalysisTask; runner: ExternalAnalysisRunner; timer?: ReturnType<typeof setTimeout> }
	private closed = false

	constructor(private readonly createRunner: () => ExternalAnalysisRunner) {}

	get busy(): boolean {
		return this.active !== undefined
	}

	submit(prompt: string): AnalysisTask {
		if (this.closed || this.active) throw new Error("Analysis unavailable or busy")
		const runner = this.createRunner()
		const job: AnalysisTask = { id: randomUUID(), model: runner.model, status: "running", createdAt: Date.now() }
		while (this.jobs.size >= MAX_HISTORY) {
			const oldest = this.jobs.keys().next()
			if (oldest.done) break
			this.jobs.delete(oldest.value)
		}
		this.jobs.set(job.id, job)
		const active: NonNullable<ExternalAnalysisTasks["active"]> = { job, runner }
		this.active = active
		active.timer = setTimeout(() => this.stop(job.id, "timed_out"), TASK_TIMEOUT_MS)
		void this.execute(active, prompt)
		return { ...job }
	}

	get(id: string): AnalysisTask | undefined {
		const job = this.jobs.get(id)
		return job && { ...job }
	}

	cancel(id: string): AnalysisTask | undefined {
		this.stop(id, "cancelled")
		return this.get(id)
	}

	private stop(id: string, status: "cancelled" | "timed_out" | "failed"): void {
		const active = this.active
		if (!active || active.job.id !== id || active.job.status !== "running") return
		active.job.status = status
		active.job.finishedAt = Date.now()
		if (active.timer) clearTimeout(active.timer)
		try {
			void Promise.resolve(active.runner.abort()).catch(() => {
				// Retain the active slot until the provider stream settles.
			})
		} catch {
			// Retain the active slot until the provider stream settles.
		}
	}

	private async execute(active: NonNullable<ExternalAnalysisTasks["active"]>, prompt: string): Promise<void> {
		const { job, runner } = active
		let result = ""
		let bytes = 0
		let previousLastUnit = 0
		try {
			for await (const text of runner.stream(prompt)) {
				if (job.status !== "running") return
				if (!text.length) continue
				bytes += Buffer.byteLength(text, "utf8")
				const firstUnit = text.charCodeAt(0)
				if (previousLastUnit >= 0xd800 && previousLastUnit <= 0xdbff && firstUnit >= 0xdc00 && firstUnit <= 0xdfff) {
					// A split surrogate pair encodes to four bytes, two fewer than its separate halves.
					bytes -= 2
				}
				previousLastUnit = text.charCodeAt(text.length - 1)
				if (bytes > MAX_RESULT_BYTES) {
					job.error = "Response exceeds the result size limit"
					this.stop(job.id, "failed")
					return
				}
				result += text
			}
			if (job.status === "running") {
				job.status = "completed"
				job.result = result
			}
		} catch {
			if (job.status === "running") {
				job.status = "failed"
				job.error = "Model request failed"
			}
		} finally {
			if (active.timer) clearTimeout(active.timer)
			job.finishedAt ??= Date.now()
			if (this.active === active) this.active = undefined
		}
	}

	dispose(): void {
		this.closed = true
		if (this.active) this.stop(this.active.job.id, "cancelled")
		this.jobs.clear()
	}
}
