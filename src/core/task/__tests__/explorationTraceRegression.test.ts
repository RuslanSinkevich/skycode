import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { StreamObservationCounter, type StreamObservation } from "../../api/transform/stream-observation"
import { ExplorationTrace } from "../explorationTrace"

/**
 * Регрессии, не покрытые explorationTrace.test.ts:
 *  - ограниченный размер хранилища при долгом исследовании;
 *  - сохранение анонимности метаданных на длинной дистанции;
 *  - неизвестная / отсутствующая причина завершения потока.
 */

describe("ExplorationTrace regression", () => {
	it("keeps the event ring bounded and shared across stages during a long exploration", () => {
		const trace = new ExplorationTrace()
		for (let i = 1; i <= 100; i++) {
			trace.observe({ tool: "read_file", params: { path: `src/mod${i % 200}/file${i}.ts` }, result: `body ${i}`, request: i, elapsedMs: 1 })
		}
		const events = trace.snapshot()
		// Кольцо на 64 записи: остаются только последние, старые вытесняются по FIFO.
		assert.equal(events.length, 64)
		assert.match(events[0].text, /request=37 .*totalCalls=37 /)
		assert.match(events[63].text, /request=100 .*totalCalls=100 /)
		assert.doesNotMatch(JSON.stringify(events), /request=36 /)
		// Фильтр по времени и защита от внешней мутации внутреннего буфера.
		assert.equal(trace.snapshot(0).length, 64)
		assert.equal(trace.snapshot(Number.MAX_SAFE_INTEGER).length, 0)
		events[0].text = "tampered"
		assert.doesNotMatch(trace.snapshot()[0].text, /tampered/)

		// Лимит общий для обеих стадий, а не по 64 на каждую.
		const mixed = new ExplorationTrace()
		for (let i = 1; i <= 60; i++) {
			mixed.observe({ tool: "search_files", params: { regex: `pattern${i}` }, result: `Found 0 results.`, request: i, elapsedMs: 1 })
		}
		const clean: StreamObservation = { finish: "stop", chunks: 3, rawText: 6, rawReasoning: 0, rawToolDeltas: 0, text: 6, reasoning: 0, toolDeltas: 0 }
		for (let i = 0; i < 10; i++) mixed.stream(100 + i, clean)
		const mixedEvents = mixed.snapshot()
		assert.equal(mixedEvents.length, 64)
		assert.equal(mixedEvents.filter(e => e.text.includes("stage=provider")).length, 10)
		assert.equal(mixedEvents.filter(e => e.text.includes("stage=exploration")).length, 54)
		assert.match(mixedEvents[63].text, /stage=provider/)
	})

	it("refreshes recency of repeated call signatures so the loop signal survives eviction", () => {
		const trace = new ExplorationTrace()
		const call = (path: string, request: number) => trace.observe({ tool: "read_file", params: { path }, result: "same body", request, elapsedMs: 1 })
		const last = () => {
			const events = trace.snapshot()
			return events[events.length - 1].text
		}

		call("hot.ts", 1)
		assert.match(last(), /sameCall=1 /)
		// 127 холодных вызовов заполняют карту счётчиков до предела (128), hot остаётся старейшим.
		for (let i = 0; i < 127; i++) call(`cold${i}.ts`, 2 + i)
		assert.match(last(), /sameCall=1 /)
		// Повторный hot-вызов должен обновить позицию (LRU), иначе счётчик зацикливания обнулится.
		call("hot.ts", 129)
		assert.match(last(), /sameCall=2 /)
		// Новый уникальный ключ вытесняет старейшего холодного, а не активно повторяемый.
		call("cold127.ts", 130)
		call("hot.ts", 131)
		assert.match(last(), /sameCall=3 /)
		call("cold126.ts", 132)
		assert.match(last(), /sameCall=2 /)
		call("cold0.ts", 133)
		assert.match(last(), /sameCall=1 /)
		assert.equal(trace.snapshot().length, 64)
	})

	it("preserves anonymity of metadata over a long exploration", () => {
		const trace = new ExplorationTrace()
		const secrets = [
			"SecretInvoiceModule",
			"invoice_payment_schedule",
			"C:\\Users\\Sinkevich\\private\\contract.ts",
			"BEGIN PRIVATE KEY",
			"reasoning: plan to exfiltrate",
		]
		for (let i = 0; i < 100; i++) {
			trace.observe({
				tool: "read_file",
				params: { path: `src/SecretInvoiceModule/file${i}.ts`, start_line: i },
				result: `line 1|invoice_payment_schedule\nline 2|BEGIN PRIVATE KEY\nreasoning: plan to exfiltrate ${i}`,
				request: i + 1,
				elapsedMs: 5,
			})
			trace.observe({
				tool: "search_files",
				params: { path: "C:\\Users\\Sinkevich\\private\\contract.ts", regex: `invoice_payment_schedule${i}` },
				result: `Found 1 result.\nsrc/SecretInvoiceModule/file${i}.ts:1:BEGIN PRIVATE KEY`,
				request: i + 1,
				elapsedMs: 5,
			})
			trace.observe({
				tool: "read_symbol",
				params: { path: `src/SecretInvoiceModule/file${i}.ts`, symbol: `SecretInvoiceModule${i}` },
				result: `Symbol "SecretInvoiceModule${i}" not found in file.`,
				request: i + 1,
				elapsedMs: 5,
			})
		}
		trace.guard(150, 300, 40)

		const events = trace.snapshot()
		assert.equal(events.length, 64)
		const serialized = JSON.stringify(events)
		for (const secret of secrets) {
			assert.ok(!serialized.includes(secret), `утечка содержимого в метаданные: ${secret}`)
		}
		// Никаких сырых sha256-дайджестов: идентификаторы целей — маленькие счётчики.
		assert.doesNotMatch(serialized, /[0-9a-f]{32,}/i)
		// Каждая запись — фиксированный структурированный заголовок, без произвольного текста.
		for (const event of events) {
			assert.match(event.text, /^\[TOOL_DIAGNOSTIC\] stage=(exploration|provider) code=[a-z-]+ /)
		}
		// Агрегаты при этом сохраняются: счётчики и длительность доступны для диагностики.
		assert.match(serialized, /stage=exploration code=(full-read|search-failed-or-partial|symbol-missing-or-partial) tool=(read_file|search_files|read_symbol)/)
		assert.match(serialized, /totalCalls=\d+ streak=\d+ totalChars=\d+/)
		assert.match(events[events.length - 1].text, /stage=exploration code=guard-nudge request=150 streak=300 limit=40/)
	})

	it("normalizes unknown and missing stream finish reasons to a closed vocabulary", () => {
		const trace = new ExplorationTrace()

		// Провайдер вернул незнакомую причину завершения — она не должна попадать в лог как есть.
		const counter = new StreamObservationCounter()
		counter.raw({ delta: { content: "partial answer" }, finish_reason: "eos_token" })
		const anomaly = counter.anomaly()
		assert.equal(anomaly?.finish, "other")
		trace.stream(7, anomaly!)
		const unknown = trace.snapshot()[0].text
		assert.match(unknown, /stage=provider code=stream-observation request=7 finish=other /)
		assert.match(unknown, /rawText=14/)
		assert.doesNotMatch(unknown, /partial answer/)

		// Поток оборвался до finish_reason — различимый код missing, а не other.
		const truncated = new StreamObservationCounter()
		truncated.raw({ delta: { content: "half an answer" } })
		assert.equal(truncated.anomaly()?.finish, "missing")
		trace.stream(8, truncated.anomaly()!)
		assert.match(trace.snapshot().at(-1)!.text, /finish=missing chunks=1 rawText=14/)

		// Некорректные счётчики из сломанного адаптера не должны попадать в метрики.
		const broken = {
			finish: "eos_token",
			chunks: -3,
			rawText: 1.5,
			rawReasoning: Number.NaN,
			rawToolDeltas: Number.MAX_SAFE_INTEGER + 1,
			text: undefined,
			reasoning: null,
			toolDeltas: 4,
		} as unknown as StreamObservation
		trace.stream(9, broken)
		assert.match(trace.snapshot().at(-1)!.text, /finish=other chunks=0 rawText=0 rawReasoning=0 rawToolDeltas=0 text=0 reasoning=0 toolDeltas=4/)

		// emitted() игнорирует нецелые и отрицательные величины (finish=length — аномалия фиксируется всегда).
		const emitted = new StreamObservationCounter()
		emitted.raw({ delta: { content: "answer" }, finish_reason: "length" })
		emitted.emitted("text", -5)
		emitted.emitted("text", 1.5)
		emitted.emitted("text", Number.NaN)
		assert.equal(emitted.anomaly()?.text, 0)
		emitted.emitted("text")
		assert.equal(emitted.anomaly()?.text, 1)
	})
})
