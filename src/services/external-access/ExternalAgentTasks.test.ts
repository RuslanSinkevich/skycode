import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import { describe, it } from "mocha"
import { type AgentSnapshot, ExternalAgentTasks } from "./ExternalAgentTasks"

async function until(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 200; i++) {
		if (predicate()) return
		await delay(5)
	}
	throw new Error("Expected task state was not reached")
}

describe("ExternalAgentTasks", () => {
	it("retains a copy of authorized last-request usage without leaking it in non-diagnostic mode", async () => {
		const contextUsage = { source: "last-reported-request" as const, requestTimestamp: 10, tokensUsed: 5000,
			contextWindow: 128000, autoCompactThresholdTokens: 96000 }
		const launch = async () => ({
			sessionId: "owned-session", taskId: "owned-task",
			snapshot: (): AgentSnapshot => ({ status: "completed", result: "done", contextUsage }),
			cancel: async () => {},
		})
		for (const enabled of [true, false]) {
			const tasks = new ExternalAgentTasks(launch, 1000, 5, false, 5000, enabled)
			try {
				const job = tasks.submit("test")
				await until(() => !tasks.busy)
				const usage = tasks.get(job.id)?.contextUsage
				assert.deepEqual(usage, enabled ? contextUsage : undefined)
				if (usage) {
					usage.tokensUsed = 1
					assert.equal(tasks.get(job.id)?.contextUsage?.tokensUsed, 5000)
				}
			} finally { tasks.dispose() }
		}
	})
	it("waits for local approval and returns only the first terminal result", async () => {
		let approve = () => {}
		const consent = new Promise<void>((resolve) => { approve = resolve })
		let state: AgentSnapshot = { status: "awaiting_user", awaiting: "tool" }
		const tasks = new ExternalAgentTasks(async () => {
			await consent
			return { sessionId: "owned-session", taskId: "owned-task", snapshot: () => state, cancel: async () => {} }
		}, 1000, 5)
		try {
			const job = tasks.submit("test")
			assert.equal(job.status, "awaiting_launch_approval")
			assert.throws(() => tasks.submit("second"))
			approve()
			await until(() => tasks.get(job.id)?.status === "awaiting_user")
			assert.equal(tasks.get(job.id)?.awaiting, "tool")
			state = { status: "completed", result: "answer" }
			await until(() => !tasks.busy)
			state = { status: "completed", result: "later local conversation" }
			assert.equal(tasks.get(job.id)?.result, "answer")
			assert.equal(tasks.get(job.id)?.sessionId, "owned-session")
			assert.equal("prompt" in (tasks.get(job.id) ?? {}), false)
		} finally { approve(); tasks.dispose() }
	})

	it("rejects a locally declined request without launching", async () => {
		const tasks = new ExternalAgentTasks(async () => undefined, 1000, 5)
		try {
			const job = tasks.submit("test")
			await until(() => !tasks.busy)
			assert.equal(tasks.get(job.id)?.status, "rejected")
		} finally { tasks.dispose() }
	})

	it("cancels pending approval and ignores late consent", async () => {
		let resolveConsent = () => {}
		const consent = new Promise<void>((resolve) => { resolveConsent = resolve })
		let launched = false
		const tasks = new ExternalAgentTasks(async (_prompt, signal) => {
			await consent
			if (signal.aborted) return undefined
			launched = true
			return undefined
		}, 1000, 5)
		try {
			const job = tasks.submit("test")
			assert.equal(tasks.cancel(job.id)?.status, "cancelling")
			assert.equal(tasks.busy, true)
			resolveConsent()
			await until(() => !tasks.busy)
			assert.equal(tasks.get(job.id)?.status, "cancelled")
			assert.equal(launched, false)
		} finally { resolveConsent(); tasks.dispose() }
	})

	it("cancels the owned handle and waits for cleanup before releasing the slot", async () => {
		let release = () => {}
		const cleanup = new Promise<void>((resolve) => { release = resolve })
		let aborts = 0
		const tasks = new ExternalAgentTasks(async () => ({
			sessionId: "owned-session", taskId: "owned-task", snapshot: () => ({ status: "running" }),
			cancel: async () => { aborts++; await cleanup },
		}), 1000, 5)
		try {
			const job = tasks.submit("test")
			await until(() => tasks.get(job.id)?.status === "running")
			assert.equal(tasks.cancel(job.id)?.status, "cancelling")
			await until(() => aborts === 1)
			assert.equal(tasks.busy, true)
			tasks.cancel(job.id)
			assert.equal(aborts, 1)
			release()
			await until(() => !tasks.busy)
			assert.equal(tasks.get(job.id)?.status, "cancelled")
		} finally { release(); tasks.dispose() }
	})

	it("times out an active task and invokes cancellation", async () => {
		let aborts = 0
		const tasks = new ExternalAgentTasks(async () => ({
			sessionId: "owned-session", taskId: "owned-task", snapshot: () => ({ status: "running" }),
			cancel: async () => { aborts++ },
		}), 20, 5)
		try {
			const job = tasks.submit("test")
			await until(() => !tasks.busy)
			assert.equal(tasks.get(job.id)?.status, "timed_out")
			assert.equal(aborts, 1)
		} finally { tasks.dispose() }
	})
	it("cancels a handle that arrives after the cancellation request", async () => {
		let release = () => {}
		const launch = new Promise<void>((resolve) => { release = resolve })
		let stopped = 0
		const tasks = new ExternalAgentTasks(async () => {
			await launch
			return { sessionId: "owned-session", taskId: "owned-task", snapshot: () => ({ status: "running" }), cancel: async () => { stopped++ } }
		}, 1000, 5)
		try {
			const job = tasks.submit("test")
			tasks.cancel(job.id)
			release()
			await until(() => !tasks.busy)
			assert.equal(stopped, 1)
			assert.equal(tasks.get(job.id)?.status, "cancelled")
		} finally { release(); tasks.dispose() }
	})

	it("continues an owned completed session without returning the old receipt", async () => {
		let nextState: AgentSnapshot = { status: "running" }
		let continued = 0
		const tasks = new ExternalAgentTasks(async () => ({
			sessionId: "owned-session", taskId: "owned-task",
			snapshot: () => ({ status: "completed", result: "first" }),
			cancel: async () => {},
			canContinue: () => true,
			continue: async () => {
				continued++
				return { sessionId: "owned-session", taskId: "owned-task", snapshot: () => nextState, cancel: async () => {} }
			},
		}), 1000, 5)
		try {
			const first = tasks.submit("first")
			await until(() => !tasks.busy)
			assert.equal(tasks.listSessions()[0]?.continuable, true)
			assert.throws(() => tasks.submit("wrong", "unowned"))
			const second = tasks.submit("next", "owned-session")
			await until(() => tasks.get(second.id)?.status === "running")
			assert.equal(continued, 1)
			nextState = { status: "completed", result: "second" }
			await until(() => !tasks.busy)
			assert.equal(tasks.get(first.id)?.result, "first")
			assert.equal(tasks.get(second.id)?.result, "second")
			assert.equal(tasks.get(second.id)?.sessionId, "owned-session")
			assert.deepEqual(tasks.getEvents(second.id)?.map((event) => event.status), ["awaiting_launch_approval", "running", "completed"])
		} finally { tasks.dispose() }
	})

	it("quarantines a failed cancellation without an endless cleanup loop", async () => {
		let state: AgentSnapshot = { status: "running" }
		const tasks = new ExternalAgentTasks(async () => ({
			sessionId: "owned-session", taskId: "owned-task", snapshot: () => state,
			cancel: async () => { throw new Error("stop failed") },
		}), 1000, 5, true, 20)
		try {
			const job = tasks.submit("test")
			await until(() => tasks.get(job.id)?.status === "running")
			tasks.cancel(job.id)
			await until(() => tasks.get(job.id)?.status === "failed")
			assert.equal(tasks.busy, true)
			assert.throws(() => tasks.submit("overlap"))
			state = { status: "stopped" }
			assert.equal(tasks.busy, false)
		} finally { tasks.dispose() }
	})

	it("closes a completed session, blocks submits while closing and keeps job history", async () => {
		let releaseClose = () => {}
		const closeGate = new Promise<void>((resolve) => { releaseClose = resolve })
		let closes = 0
		const tasks = new ExternalAgentTasks(async () => ({
			sessionId: "owned-session", taskId: "owned-task",
			snapshot: () => ({ status: "completed", result: "answer" }),
			cancel: async () => {},
			canContinue: () => true,
			continue: async () => undefined,
			close: async () => { closes++; await closeGate },
		}), 1000, 5)
		try {
			const job = tasks.submit("first")
			await until(() => !tasks.busy)
			assert.equal(tasks.listSessions()[0]?.closable, true)
			// [SKYCODE] Чужую сессию проверяем при idle: под closing-локом любой id даёт /busy/.
			await assert.rejects(tasks.closeSession("external_00000000-0000-0000-0000-000000000000"), /closeable/)
			const closing = tasks.closeSession("owned-session")
			assert.equal(tasks.busy, true)
			assert.throws(() => tasks.submit("overlap"), /busy/)
			await assert.rejects(tasks.closeSession("owned-session"), /busy/)
			releaseClose()
			assert.deepEqual(await closing, { closed: "owned-session" })
			assert.equal(closes, 1)
			assert.equal(tasks.busy, false)
			assert.deepEqual(tasks.listSessions(), [])
			assert.equal(tasks.get(job.id)?.result, "answer")
			assert.ok(tasks.getEvents(job.id)?.some((event) => event.status === "completed"))
			await assert.rejects(tasks.closeSession("owned-session"), /closeable/)
			assert.doesNotThrow(() => tasks.submit("after close"))
			await until(() => !tasks.busy)
		} finally { releaseClose(); tasks.dispose() }
	})

	it("closes every closeable session, skips non-continuable ones and retains failed receipts", async () => {
		const tasks = new ExternalAgentTasks(async (prompt) => ({
			sessionId: "external_" + prompt, taskId: "task-" + prompt,
			snapshot: () => ({ status: "completed", result: prompt }),
			cancel: async () => {},
			canContinue: () => prompt !== "static",
			continue: async () => undefined,
			close: async () => { if (prompt === "boom") throw new Error("local window refused") },
		}), 1000, 5)
		try {
			for (const prompt of ["ok", "boom", "static"]) {
				tasks.submit(prompt)
				await until(() => !tasks.busy)
			}
			const result = await tasks.closeCompletedSessions()
			assert.deepEqual(result.closed, ["external_ok"])
			assert.deepEqual(result.failed, ["external_boom"])
			assert.deepEqual(result.skipped, ["external_static"])
			assert.deepEqual(tasks.listSessions().map((session) => session.sessionId).sort(), ["external_boom", "external_static"])
			assert.equal(tasks.busy, false)
			assert.doesNotThrow(() => tasks.submit("after bulk"))
			await until(() => !tasks.busy)
		} finally { tasks.dispose() }
	})

	it("refuses a 17th session until one is explicitly closed instead of evicting live receipts", async () => {
		const tasks = new ExternalAgentTasks(async (prompt) => ({
			sessionId: "external_" + prompt, taskId: "task-" + prompt,
			snapshot: () => ({ status: "completed", result: prompt }),
			cancel: async () => {},
			canContinue: () => true,
			continue: async () => undefined,
			close: async () => {},
		}), 1000, 5)
		try {
			for (let i = 0; i < 16; i++) {
				tasks.submit("s" + i)
				await until(() => !tasks.busy)
			}
			const owned = tasks.listSessions().map((session) => session.sessionId)
			assert.equal(owned.length, 16)
			assert.throws(() => tasks.submit("s16"), /Close completed sessions/)
			assert.deepEqual(tasks.listSessions().map((session) => session.sessionId), owned)
			assert.deepEqual(await tasks.closeSession(owned[0]), { closed: owned[0] })
			assert.doesNotThrow(() => tasks.submit("s16"))
			await until(() => !tasks.busy)
			assert.equal(tasks.listSessions().length, 16)
		} finally { tasks.dispose() }
	})

	it("runs independent jobs concurrently and cancels only the selected job", async () => {
		const states = new Map<string, AgentSnapshot>()
		const cancelled: string[] = []
		const tasks = new ExternalAgentTasks(async prompt => ({
			sessionId: prompt, taskId: prompt,
			snapshot: () => states.get(prompt) ?? { status: "running" },
			cancel: async () => { cancelled.push(prompt) },
		}), 1000, 5, false, 50, true, 2)
		try {
			const a = tasks.submit("a"), b = tasks.submit("b")
			await until(() => tasks.get(a.id)?.status === "running" && tasks.get(b.id)?.status === "running")
			assert.throws(() => tasks.submit("c"), /busy/)
			tasks.cancel(a.id)
			await until(() => tasks.get(a.id)?.status === "cancelled")
			assert.deepEqual(cancelled, ["a"])
			assert.equal(tasks.get(b.id)?.status, "running")
			const c = tasks.submit("c")
			states.set("b", { status: "completed", result: "B" })
			states.set("c", { status: "completed", result: "C" })
			await until(() => !tasks.busy)
			assert.equal(tasks.get(b.id)?.result, "B")
			assert.equal(tasks.get(c.id)?.result, "C")
		} finally { tasks.dispose() }
	})

	it("reserves a continuing session even before its handle arrives", async () => {
		let release = () => {}
		const gate = new Promise<void>(resolve => { release = resolve })
		const tasks = new ExternalAgentTasks(async prompt => ({
			sessionId: prompt, taskId: prompt,
			snapshot: () => ({ status: "completed", result: prompt }),
			cancel: async () => {},
			canContinue: () => true,
			continue: async () => { await gate; return undefined },
		}), 1000, 5, false, 50, false, 2)
		try {
			tasks.submit("owned")
			await until(() => !tasks.busy)
			const continuation = tasks.submit("next", "owned")
			assert.equal(tasks.listSessions()[0]?.continuable, false)
			assert.throws(() => tasks.submit("duplicate", "owned"), /continuable/)
			const independent = tasks.submit("other")
			await until(() => tasks.get(independent.id)?.status === "completed")
			release()
			await until(() => !tasks.busy)
			assert.equal(tasks.get(continuation.id)?.status, "rejected")
			assert.equal(tasks.listSessions().find(s => s.sessionId === "owned")?.continuable, true)
		} finally { release(); tasks.dispose() }
	})

	it("never evicts an active job while other jobs complete", async () => {
		const tasks = new ExternalAgentTasks(async prompt => ({
			sessionId: prompt, taskId: prompt,
			snapshot: () => prompt === "long" ? { status: "running" } : { status: "completed", result: prompt },
			cancel: async () => {},
		}), 5000, 5, false, 50, false, 2)
		try {
			const long = tasks.submit("long")
			await until(() => tasks.get(long.id)?.status === "running")
			for (let i = 0; i < 20; i++) {
				const short = tasks.submit("short" + i)
				await until(() => tasks.get(short.id)?.finishedAt !== undefined)
			}
			assert.equal(tasks.get(long.id)?.status, "running")
			assert.ok(tasks.getEvents(long.id)?.length)
			tasks.cancel(long.id)
			await until(() => !tasks.busy)
		} finally { tasks.dispose() }
	})

	it("blocks new work when any cancellation is quarantined", async () => {
		let state: AgentSnapshot = { status: "running" }
		const tasks = new ExternalAgentTasks(async prompt => ({
			sessionId: prompt, taskId: prompt,
			snapshot: () => prompt === "bad" ? state : { status: "running" },
			cancel: async () => { if (prompt === "bad") throw Error("cleanup failed") },
		}), 1000, 5, false, 20, false, 3)
		try {
			const bad = tasks.submit("bad"), other = tasks.submit("other")
			await until(() => tasks.get(bad.id)?.status === "running" && tasks.get(other.id)?.status === "running")
			tasks.cancel(bad.id)
			await until(() => tasks.get(bad.id)?.status === "failed")
			assert.throws(() => tasks.submit("unsafe"), /busy/)
			assert.equal(tasks.get(other.id)?.status, "running")
			state = { status: "stopped" }
			assert.doesNotThrow(() => tasks.submit("safe"))
		} finally { tasks.dispose() }
	})

	it("rejects unsafe or invalid parallel limits", () => {
		const launch = async () => undefined
		for (const limit of [0, 4, 1.5, NaN]) assert.throws(() => new ExternalAgentTasks(launch, undefined, undefined, false, undefined, false, limit), RangeError)
		assert.throws(() => new ExternalAgentTasks(launch, undefined, undefined, true, undefined, false, 2), RangeError)
	})

})
