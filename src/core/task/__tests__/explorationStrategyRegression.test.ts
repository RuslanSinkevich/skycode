import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { explorationCheckpoint } from "../explorationStrategy"
import { canStubReread, readCacheDecision, type ReadFileCacheEntry } from "../tools/handlers/readFileSlicing"

// [SKYCODE] Регрессии на граничных значениях мягких контрольных точек и на повторном чтении
// после изменения истории/контента. Дополняет explorationStrategy.test.ts, а не дублирует его:
// здесь проверяются пределы (limit±1, limit+1), вырожденные аргументы и приоритет причин промаха кэша.

const baseEntry = (over: Partial<ReadFileCacheEntry> = {}): ReadFileCacheEntry => ({
	hash: "h",
	historyLength: 20,
	deletedRangeKey: "",
	totalLines: 40,
	generation: 3,
	...over,
})

describe("explorationStrategy regression: checkpoint boundaries", () => {
	it("fires early exactly once and regular from the limit onward, including past the limit", () => {
		// limit=1: ранний чекпоинт физически невозможен, первая же проверка — regular.
		assert.equal(explorationCheckpoint(1, 1), "regular")
		assert.equal(explorationCheckpoint(2, 1), "regular")

		// limit=2: early = max(2, ceil(1)) = 2, а early < limit не выполняется → early отсутствует совсем.
		assert.equal(explorationCheckpoint(1, 2), undefined)
		assert.equal(explorationCheckpoint(2, 2), "regular")
		assert.equal(explorationCheckpoint(3, 2), "regular")

		// limit=3: early = max(2, ceil(1.5)) = 2.
		assert.deepEqual(
			[1, 2, 3, 4].map((streak) => explorationCheckpoint(streak, 3)),
			[undefined, "early", "regular", "regular"],
		)

		// limit=4: early = max(2, ceil(2)) = 2; между early и limit — тишина.
		assert.deepEqual(
			[1, 2, 3, 4, 5].map((streak) => explorationCheckpoint(streak, 4)),
			[undefined, "early", undefined, "regular", "regular"],
		)

		// limit=5: округление ceil → early = 3, а не 2.
		assert.deepEqual(
			[2, 3, 4, 5, 6].map((streak) => explorationCheckpoint(streak, 5)),
			[undefined, "early", undefined, "regular", "regular"],
		)

		// Дальше лимита подсказка не «сдувается» и не эскалирует: всегда regular.
		const limit = 6
		for (const streak of [limit, limit + 1, limit + 2, limit * 5]) {
			assert.equal(explorationCheckpoint(streak, limit), "regular", `streak=${streak}`)
		}
	})

	it("treats degenerate limits and streaks as 'no checkpoint' instead of throwing or firing", () => {
		// Лимит должен быть конечным и >= 1, иначе напоминания нет вовсе.
		for (const limit of [0, 0.5, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
			assert.equal(explorationCheckpoint(1, limit), undefined, `limit=${limit}`)
			assert.equal(explorationCheckpoint(100, limit), undefined, `limit=${limit}`)
		}
		// Счётчик до первой проверки и «сломанный» счётчик не должны ничего подсказывать.
		for (const streak of [0, -1, Number.NaN]) {
			assert.equal(explorationCheckpoint(streak, 6), undefined, `streak=${streak}`)
		}
		// Дробный streak не совпадает с целым early и не проходит limit — безопасный undefined.
		assert.equal(explorationCheckpoint(2.5, 3), undefined)
	})
})

describe("readFileSlicing regression: re-read after history or content change", () => {
	it("reports the most specific reason when several invalidators change at once", () => {
		const entry = baseEntry()

		// Ничего не изменилось, история той же длины: равная длина — не «укорочение».
		assert.equal(readCacheDecision(entry, "h", undefined, 20, 3), "hit")
		assert.equal(canStubReread(entry, "h", undefined, 20, 3), true)

		// Контент проверяется раньше всего остального.
		assert.equal(readCacheDecision(entry, "other", [0, 4], 5, 9), "content-changed")
		// Перезапись истории важнее смены диапазона удаления.
		assert.equal(readCacheDecision(entry, "h", [0, 4], 20, 9), "history-rewritten")
		// Смена диапазона важнее укорочения истории.
		assert.equal(readCacheDecision(entry, "h", [0, 4], 5, 3), "range-changed")
		// Укорочение важнее факта попадания прошлого результата в удалённый диапазон.
		assert.equal(readCacheDecision(baseEntry({ historyLength: 8, deletedRangeKey: "2-10" }), "h", [2, 10], 5, 3), "history-shortened")
	})

	it("invalidates the stub exactly at the deleted-range boundary and keeps legacy entries alive", () => {
		const entry = baseEntry()

		// Граница: прошлый результат стоит на последнем удалённом индексе → заглушка запрещена.
		const onBoundary = baseEntry({ historyLength: 10, deletedRangeKey: "2-10" })
		assert.equal(readCacheDecision(onBoundary, "h", [2, 10], 10, 3), "history-deleted")
		assert.equal(canStubReread(onBoundary, "h", [2, 10], 10, 3), false)

		// На один шаг правее диапазона — результат жив, заглушка допустима.
		const afterBoundary = baseEntry({ historyLength: 11, deletedRangeKey: "2-10" })
		assert.equal(readCacheDecision(afterBoundary, "h", [2, 10], 11, 3), "hit")
		assert.equal(canStubReread(afterBoundary, "h", [2, 10], 11, 3), true)

		// Legacy-запись без generation трактуется как поколение 0.
		const legacy = baseEntry({ generation: undefined })
		assert.equal(readCacheDecision(legacy, "h", undefined, 20), "hit")
		assert.equal(readCacheDecision(legacy, "h", undefined, 20, 1), "history-rewritten")

		// Пустой по ширине диапазон [0,0] меняет ключ "" → "0-0" и сбрасывает кэш,
		// но запись, сделанная уже под [0,0], продолжает попадать в кэш.
		assert.equal(readCacheDecision(entry, "h", [0, 0], 20, 3), "range-changed")
		assert.equal(readCacheDecision(baseEntry({ deletedRangeKey: "0-0" }), "h", [0, 0], 20, 3), "hit")
	})
})
