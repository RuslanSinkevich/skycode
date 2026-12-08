// [SKYCODE] Этот набор раньше не запускался: он лежал вне `src/**/__tests__/` (мимо спеки mocha),
// импортировал describe/it из пакета "mocha" и использовал синтаксис `@withRetry()`, на котором
// нативное срезание типов в Node спотыкается. Декоратор теперь навешивается вызовом — поведение
// то же самое, но файл грузится.
import "should"
import sinon from "sinon"
import { withRetry } from "../retry"

type RetryOptions = Parameters<typeof withRetry>[0]

/** Навешивает withRetry на метод прототипа так же, как это делает синтаксис `@withRetry()`. */
function applyRetry(proto: object, key: string, options?: RetryOptions): void {
	const descriptor = Object.getOwnPropertyDescriptor(proto, key)
	if (!descriptor) {
		throw new Error(`No method '${key}' to decorate`)
	}
	withRetry(options)(proto, key, descriptor)
	Object.defineProperty(proto, key, descriptor)
}

/** Собирает объект с одним async-генератором, обёрнутым в withRetry. */
function makeRetrying(method: (...args: any[]) => AsyncGenerator<any>, options?: RetryOptions) {
	const target = { run: method }
	applyRetry(target, "run", options)
	return target
}

async function collect(stream: AsyncGenerator<any>): Promise<any[]> {
	const chunks: any[] = []
	for await (const chunk of stream) {
		chunks.push(chunk)
	}
	return chunks
}

function rateLimitError(headers?: Record<string, string>): any {
	const error: any = new Error("Rate limit exceeded")
	error.status = 429
	if (headers) {
		error.headers = headers
	}
	return error
}

// [SKYCODE] Предел задержки таймера Node (2^31-1 мс): больше — TimeoutOverflowWarning и таймер
// срабатывает сразу. Сюда же попадают NaN и отрицательные значения — их быть не должно.
const MAX_TIMER_MS = 2_147_483_647

/** Проверяет, что задержку можно безопасно передать в setTimeout. */
function assertSafeDelay(delay: unknown): void {
	;(typeof delay === "number" && Number.isFinite(delay) && delay >= 0 && delay <= MAX_TIMER_MS).should.equal(true)
}

/**
 * Подменяет setTimeout: пишет задержки и резолвит сразу. Нужен для тестов клампа — реальный
 * таймер на 2^31-1 мс (~25 суток) повесил бы прогон.
 */
function fakeTimers(sandbox: sinon.SinonSandbox): number[] {
	const delays: number[] = []
	sandbox.stub(global as any, "setTimeout").callsFake(((callback: any, ms?: number, ...args: any[]) => {
		delays.push(ms as number)
		callback(...args)
		return 0 as any
	}) as any)
	return delays
}

describe("Retry Decorator", () => {
	// [SKYCODE] Своя песочница: глобальный sinon.restore() вычищает фейки из общей песочницы,
	// а соседние наборы (например litellm) держат там модульные стабы и полагаются на sinon.reset().
	const sandbox = sinon.createSandbox()

	afterEach(() => {
		sandbox.restore()
	})

	describe("withRetry", () => {
		it("should not retry on success", async () => {
			let callCount = 0
			const target = makeRetrying(async function* () {
				callCount++
				yield "success"
			})

			const result = await collect(target.run())

			callCount.should.equal(1)
			result.should.deepEqual(["success"])
		})

		it("should retry on rate limit (429) error", async () => {
			let callCount = 0
			const target = makeRetrying(
				async function* () {
					callCount++
					if (callCount === 1) {
						throw rateLimitError()
					}
					yield "success after retry"
				},
				{ maxRetries: 2, baseDelay: 10, maxDelay: 100 },
			)

			const result = await collect(target.run())

			callCount.should.equal(2)
			result.should.deepEqual(["success after retry"])
		})

		it("should not retry on non-rate-limit errors", async () => {
			let callCount = 0
			const target = makeRetrying(async function* () {
				callCount++
				throw new Error("Regular error")
			})

			try {
				await collect(target.run())
				throw new Error("Should have thrown")
			} catch (error: any) {
				error.message.should.equal("Regular error")
				callCount.should.equal(1)
			}
		})

		it("should respect retry-after header with delta seconds", async () => {
			let callCount = 0
			const setTimeoutSpy = sandbox.spy(global, "setTimeout")
			const target = makeRetrying(
				async function* () {
					callCount++
					if (callCount === 1) {
						throw rateLimitError({ "retry-after": "0.01" }) // 10ms delay
					}
					yield "success after retry"
				},
				{ maxRetries: 2, baseDelay: 1000 }, // Large baseDelay to ensure the header takes precedence
			)

			const result = await collect(target.run())

			callCount.should.equal(2)
			setTimeoutSpy.calledOnce.should.be.true
			const [, delay] = setTimeoutSpy.getCall(0).args
			// [SKYCODE] Дробные секунды раньше терялись в parseInt("0.01") -> 0 и ретрай шёл без паузы.
			delay?.should.equal(10)
			result.should.deepEqual(["success after retry"])
		})

		it("should fall back for a stale legacy Unix timestamp", async () => {
			const setTimeoutSpy = sandbox.spy(global, "setTimeout")
			let callCount = 0
			const fixedDate = new Date("2010-01-01T00:00:00.000Z")
			const retryTimestamp = Math.floor(fixedDate.getTime() / 1000)
			const target = makeRetrying(
				async function* () {
					callCount++
					if (callCount === 1) {
						throw rateLimitError({ "retry-after": retryTimestamp.toString() })
					}
					yield "success after retry"
				},
				{ maxRetries: 2, baseDelay: 10 },
			)

			const result = await collect(target.run())

			callCount.should.equal(2)
			setTimeoutSpy.calledOnce.should.be.true
			const [, delay] = setTimeoutSpy.getCall(0).args
			delay?.should.equal(10)
			result.should.deepEqual(["success after retry"])
		})

		it("handles future reset epochs, HTTP dates and malformed headers safely", async () => {
			const now = 1_800_000_000_000
			sandbox.stub(Date, "now").returns(now)
			const delays = fakeTimers(sandbox)
			for (const [headers, expected] of [
				[{ "x-ratelimit-reset": String(now / 1000 + 2) }, 2000],
				[{ "Retry-After": new Date(now + 3000).toUTCString() }, 3000],
				[{ "retry-after": "invalid" }, 10],
				[{ "retry-after": "-1" }, 10],
				[{ "retry-after": "0x10" }, 10],
				[{ "x-ratelimit-reset": String(now / 1000 - 1) }, 10],
			] as const) {
				let calls = 0
				const target = makeRetrying(async function* () {
					if (++calls === 1) throw rateLimitError(headers)
					yield "ok"
				}, { maxRetries: 2, baseDelay: 10 })
				;(await collect(target.run())).should.eql(["ok"])
				delays[delays.length - 1].should.equal(expected)
				assertSafeDelay(delays[delays.length - 1])
			}
		})

		it("does not retry early when the provider asks for a long delay", async () => {
			const delays = fakeTimers(sandbox)
			let calls = 0
			const error = rateLimitError({ "retry-after": "90000" })
			const target = makeRetrying(async function* () {
				calls++
				throw error
			}, { maxRetries: 3 })
			let caught: unknown
			try { await collect(target.run()) } catch (e) { caught = e }
			;(caught === error).should.be.true()
			calls.should.equal(1)
			delays.should.eql([])
		})

		it("should use exponential backoff when no retry-after header", async () => {
			const setTimeoutSpy = sandbox.spy(global, "setTimeout")
			let callCount = 0
			const baseDelay = 10
			const target = makeRetrying(
				async function* () {
					callCount++
					if (callCount === 1) {
						throw rateLimitError()
					}
					yield "success after retry"
				},
				{ maxRetries: 2, baseDelay, maxDelay: 100 },
			)

			const result = await collect(target.run())

			callCount.should.equal(2)
			setTimeoutSpy.calledOnce.should.be.true
			const [, delay] = setTimeoutSpy.getCall(0).args
			delay?.should.equal(baseDelay)
			result.should.deepEqual(["success after retry"])
		})

		it("should respect maxDelay", async () => {
			const setTimeoutSpy = sandbox.spy(global, "setTimeout")
			let callCount = 0
			const maxDelay = 10
			const target = makeRetrying(
				async function* () {
					callCount++
					if (callCount < 3) {
						throw rateLimitError()
					}
					yield "success after retries"
				},
				{ maxRetries: 3, baseDelay: 50, maxDelay },
			)

			const result = await collect(target.run())

			callCount.should.equal(3)
			setTimeoutSpy.calledOnce.should.be.true
			const [, delay] = setTimeoutSpy.getCall(0).args
			delay?.should.equal(maxDelay)
			result.should.deepEqual(["success after retries"])
		})

		it("should throw after maxRetries attempts", async () => {
			let callCount = 0
			const target = makeRetrying(
				async function* () {
					callCount++
					throw rateLimitError()
				},
				{ maxRetries: 2, baseDelay: 10 },
			)

			try {
				await collect(target.run())
				throw new Error("Should have thrown")
			} catch (error: any) {
				error.message.should.equal("Rate limit exceeded")
				callCount.should.equal(2) // Initial attempt + 1 retry
			}
		})
	})

	// [SKYCODE] Транспортные сбои на своём эндпоинте раньше прилетали пользователю сразу.
	describe("transient failures", () => {
		it("should retry a dropped connection", async () => {
			let callCount = 0
			const target = makeRetrying(
				async function* () {
					callCount++
					if (callCount === 1) {
						const error: any = new Error("Connection error.")
						error.code = "ECONNRESET"
						throw error
					}
					yield "recovered"
				},
				{ maxRetries: 3, baseDelay: 10, maxDelay: 20 },
			)

			const result = await collect(target.run())

			callCount.should.equal(2)
			result.should.deepEqual(["recovered"])
		})

		it("should retry a gateway 5xx", async () => {
			let callCount = 0
			const target = makeRetrying(
				async function* () {
					callCount++
					if (callCount === 1) {
						const error: any = new Error("Bad gateway")
						error.status = 502
						throw error
					}
					yield "recovered"
				},
				{ maxRetries: 3, baseDelay: 10, maxDelay: 20 },
			)

			await collect(target.run())

			callCount.should.equal(2)
		})

		it("should not retry a 4xx", async () => {
			let callCount = 0
			const target = makeRetrying(
				async function* () {
					callCount++
					const error: any = new Error("Bad request")
					error.status = 400
					throw error
				},
				{ maxRetries: 3, baseDelay: 10 },
			)

			try {
				await collect(target.run())
				throw new Error("Should have thrown")
			} catch (error: any) {
				error.message.should.equal("Bad request")
				callCount.should.equal(1)
			}
		})

		it("should not retry an aborted request", async () => {
			let callCount = 0
			const target = makeRetrying(
				async function* () {
					callCount++
					const error: any = new Error("Request was aborted.")
					error.name = "APIUserAbortError"
					throw error
				},
				{ maxRetries: 3, baseDelay: 10, retryAllErrors: true },
			)

			try {
				await collect(target.run())
				throw new Error("Should have thrown")
			} catch (error: any) {
				error.name.should.equal("APIUserAbortError")
				callCount.should.equal(1)
			}
		})

		it("should not replay a stream that already produced chunks", async () => {
			let callCount = 0
			const target = makeRetrying(
				async function* () {
					callCount++
					yield "first half"
					const error: any = new Error("Connection error.")
					error.code = "ECONNRESET"
					throw error
				},
				{ maxRetries: 3, baseDelay: 10 },
			)

			const received: any[] = []
			try {
				for await (const chunk of target.run()) {
					received.push(chunk)
				}
				throw new Error("Should have thrown")
			} catch (error: any) {
				error.message.should.equal("Connection error.")
				// Повторный проход выдал бы "first half" второй раз и склеил ответ сам с собой
				callCount.should.equal(1)
				received.should.deepEqual(["first half"])
			}
		})
	})
})
