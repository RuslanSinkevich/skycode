import { describe, it } from "mocha"
import "should"
import type { ApiStream } from "../../api/transform/stream"
import { ApiSlotLimiter } from "../ApiSlotLimiter"
import { normalizeGeneratedTabTitle, requestTaskTabTitle } from "../tab-title"

describe("LLM tab titles", () => {
	it("normalizes short titles and rejects verbose or structured output", () => {
		normalizeGeneratedTabTitle('Название: «Проверка API»')!.should.equal("Проверка API")
		normalizeGeneratedTabTitle("**Fix session routing**")!.should.equal("Fix session routing")
		normalizeGeneratedTabTitle("a".repeat(60))!.length.should.equal(48)
		for (const invalid of ["", "<think>secret</think>", "one\ntwo", '{"title":"x"}', "one two three four five six seven eight nine"]) {
			;(normalizeGeneratedTabTitle(invalid) === undefined).should.be.true()
		}
	})

	it("waits for the primary slot and collects only text without tools", async () => {
		const limiter = new ApiSlotLimiter(1)
		const releasePrimary = await limiter.acquire("task")
		const signal = new AbortController()
		let started = false
		const result = requestTaskTabTitle("Проверь маршрутизацию заявок", () => ({
			abort() {},
			createMessage: async function* (system, messages, tools): ApiStream {
				started = true
				system.should.containEql("ONLY the title")
				JSON.stringify(messages).should.containEql("Проверь маршрутизацию заявок")
				;(tools === undefined).should.be.true()
				yield { type: "reasoning", reasoning: "not a title" }
				yield { type: "text", text: "Проверка " }
				yield { type: "text", text: "маршрутизации" }
			},
		}), limiter, "title:task", signal.signal)
		started.should.be.false()
		limiter.queuedCount.should.equal(1)
		releasePrimary()
		;(await result)!.should.equal("Проверка маршрутизации")
		limiter.activeCount.should.equal(0)
	})

	it("cancellation while queued skips the model and releases the queue", async () => {
		const limiter = new ApiSlotLimiter(1)
		const releasePrimary = await limiter.acquire("task")
		const signal = new AbortController()
		let started = false
		const result = requestTaskTabTitle("test", () => { started = true; throw new Error("unexpected") }, limiter, "title:task", signal.signal)
		signal.abort()
		;((await result) === undefined).should.be.true()
		started.should.be.false()
		limiter.queuedCount.should.equal(0)
		releasePrimary()
	})

	it("provider errors leave the fallback title and release the slot", async () => {
		const limiter = new ApiSlotLimiter(1)
		const result = await requestTaskTabTitle("test", () => ({
			abort() {},
			createMessage: async function* (): ApiStream { throw new Error("provider error") },
		}), limiter, "title:task", new AbortController().signal)
		;(result === undefined).should.be.true()
		limiter.activeCount.should.equal(0)
	})
})
