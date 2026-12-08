import { describe, it } from "mocha"
import "should"
import { ApiSlotLimiter, DEFAULT_API_TOKEN_BUDGET, estimateApiRequestTokens, isApiPressure, MAX_CONCURRENT_API_REQUESTS, resolveApiSlotLimit, resolveApiTokenBudget } from "../ApiSlotLimiter"

const tick = () => new Promise<void>((r) => setImmediate(r))

describe("ApiSlotLimiter", () => {
	it("has a default limit of 1 (corporate server)", () => {
		MAX_CONCURRENT_API_REQUESTS.should.equal(1)
	})

	describe("resolveApiSlotLimit", () => {
		it("accepts only '1', '2', '3'", () => {
			resolveApiSlotLimit("1").should.equal(1)
			resolveApiSlotLimit("2").should.equal(2)
			resolveApiSlotLimit("3").should.equal(3)
		})

		it("falls back to 1 for anything else", () => {
			for (const bad of [
				undefined,
				"",
				"0",
				"-1",
				"4",
				"10",
				"2.5",
				"abc",
				"NaN",
				"  ",
				"1e1",
				" 3 ",
				"03",
				"0x3",
				"3e0",
			]) {
				resolveApiSlotLimit(bad).should.equal(1)
			}
		})
	})

	describe("constructor limit validation", () => {
		it("accepts integers 1..3", () => {
			for (const ok of [1, 2, 3]) {
				;(() => new ApiSlotLimiter(ok)).should.not.throw()
			}
		})

		it("throws RangeError on invalid explicit limit", () => {
			for (const bad of [0, -1, 4, 10, 1.5, Number.NaN]) {
				;(() => new ApiSlotLimiter(bad)).should.throw(RangeError)
			}
		})
	})

	it("grants up to the limit immediately and queues the rest", async () => {
		const l = new ApiSlotLimiter(2, { adaptive: false, tokenBudget: DEFAULT_API_TOKEN_BUDGET })
		const a = await l.acquire("a")
		const b = await l.acquire("b")
		let granted = false
		const p = l.acquire("c").then((r) => {
			granted = true
			return r
		})
		await tick()
		granted.should.equal(false)
		l.isQueued("c").should.equal(true)
		l.activeCount.should.equal(2)
		a()
		const c = await p
		b()
		c()
		l.activeCount.should.equal(0)
	})

	it("release hands the slot to waiters in FIFO order", async () => {
		const l = new ApiSlotLimiter(1)
		const order: string[] = []
		const r1 = await l.acquire("a")
		const pb = l.acquire("b").then((r) => {
			order.push("b")
			return r
		})
		const pc = l.acquire("c").then((r) => {
			order.push("c")
			return r
		})
		await tick()
		order.should.eql([])
		r1()
		const rb = await pb
		await tick()
		order.should.eql(["b"])
		l.activeCount.should.equal(1)
		rb()
		await pc
		order.should.eql(["b", "c"])
		l.isQueued("c").should.equal(false)
	})

	it("double release does not free an extra slot", async () => {
		const l = new ApiSlotLimiter(1)
		const r1 = await l.acquire("a")
		const pb = l.acquire("b")
		const pc = l.acquire("c")
		r1()
		r1()
		const rb = await pb
		await tick()
		l.isQueued("c").should.equal(true)
		l.activeCount.should.equal(1)
		rb()
		await pc
		l.activeCount.should.equal(1)
	})

	it("abort while queued removes the waiter and rejects", async () => {
		const l = new ApiSlotLimiter(1)
		const r1 = await l.acquire("a")
		const ac = new AbortController()
		const pb = l.acquire("b", ac.signal)
		const pc = l.acquire("c")
		l.isQueued("b").should.equal(true)
		ac.abort()
		let rejected = false
		await pb.catch(() => {
			rejected = true
		})
		rejected.should.equal(true)
		l.isQueued("b").should.equal(false)
		l.queuedCount.should.equal(1)
		r1()
		await pc
		l.activeCount.should.equal(1)
	})

	it("rejects immediately if the signal is already aborted", async () => {
		const l = new ApiSlotLimiter(1)
		const ac = new AbortController()
		ac.abort()
		let rejected = false
		await l.acquire("a", ac.signal).catch(() => {
			rejected = true
		})
		rejected.should.equal(true)
		l.activeCount.should.equal(0)
	})
	it("validates the configured aggregate token budget", () => {
		resolveApiTokenBudget("16000").should.equal(16000)
		resolveApiTokenBudget("2000000").should.equal(2000000)
		for (const bad of [undefined, "", "15999", "2000001", "1e5", " 128000", "0128000", "0"]) {
			resolveApiTokenBudget(bad).should.equal(DEFAULT_API_TOKEN_BUDGET)
		}
	})

	it("estimates prompt, history, tool descriptions and output reservation", () => {
		const base = estimateApiRequestTokens("system", [], [], 1000)
		base.should.be.greaterThan(1000)
		estimateApiRequestTokens("system", [{ content: "x".repeat(1000) }], [], 1000).should.be.greaterThan(base)
		estimateApiRequestTokens("system", [], [{ description: "x".repeat(1000) }], 1000).should.be.greaterThan(base)
		estimateApiRequestTokens("system", [], [], 2000).should.equal(base + 1000)
		const image = estimateApiRequestTokens("system", [{ content: [{ type: "image", source: { type: "base64", data: "A".repeat(200000) } }] }], [], 1000)
		image.should.be.greaterThan(base + 1000)
		image.should.be.lessThan(3000)
	})

	it("queues by combined token weight, without letting smaller later requests jump ahead", async () => {
		const l = new ApiSlotLimiter(3, { tokenBudget: 100, adaptive: false })
		const a = await l.acquire("a", undefined, 70)
		const pb = l.acquire("b", undefined, 60)
		const pc = l.acquire("c", undefined, 20)
		l.snapshot().activeEstimatedTokens.should.equal(70)
		l.snapshot().queuedEstimatedTokens.should.equal(80)
		l.queuedCount.should.equal(2)
		a()
		const b = await pb
		const c = await pc
		l.snapshot().activeEstimatedTokens.should.equal(80)
		b()
		c()
		l.activeCount.should.equal(0)
		l.snapshot().activeEstimatedTokens.should.equal(0)
	})

	it("admits an oversized estimate exclusively, avoiding permanent queue deadlock", async () => {
		const l = new ApiSlotLimiter(3, { tokenBudget: 100, adaptive: false })
		const a = await l.acquire("large", undefined, 150)
		const pb = l.acquire("small", undefined, 1)
		l.isQueued("small").should.equal(true)
		l.snapshot().activeEstimatedTokens.should.equal(150)
		a()
		const b = await pb
		b()
		l.snapshot().activeEstimatedTokens.should.equal(0)
	})

	it("drains the queue after cancelling a heavy head waiter", async () => {
		const l = new ApiSlotLimiter(3, { tokenBudget: 100, adaptive: false })
		const a = await l.acquire("a", undefined, 70)
		const ac = new AbortController()
		const heavy = l.acquire("heavy", ac.signal, 80).catch(() => "aborted")
		const small = l.acquire("small", undefined, 20)
		ac.abort()
		;(await heavy).should.equal("aborted")
		const b = await small
		l.snapshot().activeEstimatedTokens.should.equal(90)
		a()
		b()
	})

	it("recovers slowly after provider pressure without cancelling active streams", async () => {
		let now = 1000
		const l = new ApiSlotLimiter(3, { adaptive: true, tokenBudget: 1000, now: () => now })
		l.snapshot().currentLimit.should.equal(1)
		for (let i = 0; i < 4; i++) l.reportSuccess()
		l.snapshot().currentLimit.should.equal(2)
		const a = await l.acquire("a")
		const b = await l.acquire("b")
		const pc = l.acquire("c")
		l.reportPressure({ status: 429 })
		l.snapshot().currentLimit.should.equal(1)
		l.activeCount.should.equal(2)
		a()
		l.isQueued("c").should.equal(true)
		for (let i = 0; i < 10; i++) l.reportSuccess()
		l.snapshot().currentLimit.should.equal(1)
		b()
		const c = await pc
		c()
		now += 30_000
		for (let i = 0; i < 3; i++) l.reportSuccess()
		l.snapshot().currentLimit.should.equal(1)
		l.reportSuccess()
		l.snapshot().currentLimit.should.equal(2)
		for (let i = 0; i < 4; i++) l.reportSuccess()
		l.snapshot().currentLimit.should.equal(3)
	})

	it("distinguishes overload and transport failures from unrelated failures", () => {
		for (const error of [{ status: 429 }, { status: 503 }, { status: 529 }, { code: "ETIMEDOUT" }, { message: "connection error" }]) {
			isApiPressure(error).should.equal(true)
		}
		for (const error of [{ status: 401 }, { status: 403 }, { status: 400, message: "context window exceeded" }, { name: "AbortError", status: 429 }, null]) {
			isApiPressure(error).should.equal(false)
		}
	})

})
