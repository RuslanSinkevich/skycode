import assert from "node:assert/strict"
import { setImmediate as nextTurn } from "node:timers/promises"
import { describe, it } from "mocha"
import { ExternalAnalysisTasks } from "./ExternalAnalysisTasks"

describe("ExternalAnalysisTasks", () => {
	it("returns the completed text without keeping the prompt", async () => {
		const tasks = new ExternalAnalysisTasks(() => ({
			model: "test",
			async *stream(prompt) { assert.equal(prompt, "question"); yield "hello "; yield "world" },
			abort() {},
		}))
		try {
			const job = tasks.submit("question")
			await nextTurn()
			assert.equal(tasks.get(job.id)?.status, "completed")
			assert.equal(tasks.get(job.id)?.result, "hello world")
			assert.equal(tasks.busy, false)
			assert.equal("prompt" in (tasks.get(job.id) ?? {}), false)
		} finally { tasks.dispose() }
	})

	it("keeps the slot occupied until cancellation actually settles", async () => {
		let release = () => {}
		let aborts = 0
		const blocked = new Promise<void>((resolve) => { release = resolve })
		const tasks = new ExternalAnalysisTasks(() => ({
			model: "test",
			async *stream() { await blocked; yield "ignored" },
			async abort() { aborts++; throw new Error("Provider abort failed") },
		}))
		try {
			const job = tasks.submit("question")
			assert.equal(tasks.cancel(job.id)?.status, "cancelled")
			assert.equal(aborts, 1)
			assert.throws(() => tasks.submit("another"))
			release()
			await nextTurn()
			assert.equal(tasks.get(job.id)?.result, undefined)
			assert.equal(tasks.busy, false)
		} finally { release(); tasks.dispose() }
	})

	it("records oversized output immediately while the iterator is still closing", async () => {
		let aborts = 0
		let release = () => {}
		const closing = new Promise<void>((resolve) => { release = resolve })
		const tasks = new ExternalAnalysisTasks(() => ({
			model: "test",
			async *stream() {
				try {
					yield "é".repeat(65 * 1024)
				} finally {
					await closing
				}
			},
			abort() { aborts++ },
		}))
		try {
			const job = tasks.submit("question")
			await nextTurn()
			assert.equal(tasks.get(job.id)?.status, "failed")
			assert.equal(tasks.get(job.id)?.result, undefined)
			assert.equal(typeof tasks.get(job.id)?.finishedAt, "number")
			assert.equal(aborts, 1)
			assert.equal(tasks.busy, true)
			release()
			await nextTurn()
			assert.equal(tasks.busy, false)
		} finally { release(); tasks.dispose() }
	})

	it("accepts the exact UTF-8 result limit when a surrogate pair spans chunks", async () => {
		const prefix = "x".repeat(128 * 1024 - 4)
		const tasks = new ExternalAnalysisTasks(() => ({
			model: "test",
			async *stream() {
				yield prefix + "\uD83D"
				yield ""
				yield "\uDE00"
			},
			abort() {},
		}))
		try {
			const job = tasks.submit("question")
			await nextTurn()
			assert.equal(tasks.get(job.id)?.status, "completed")
			assert.equal(tasks.get(job.id)?.result, prefix + "\uD83D\uDE00")
		} finally { tasks.dispose() }
	})
})
