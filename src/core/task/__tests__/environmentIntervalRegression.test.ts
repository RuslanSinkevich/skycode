// [SKYCODE] Регрессия: секция с minIntervalMs не должна отправляться чаще интервала,
// а при наступлении интервала — отправляться с обновлённым sentAt.

import { expect } from "chai"

import { selectEnvSections } from "../environmentDetailsDiff"

describe("selectEnvSections: minIntervalMs", () => {
	it("не отправляет неизменную секцию при now=999 и отправляет при now=1000", () => {
		const body = "# Current Time\n10:00:00"
		const sections = [{ key: "time", body, minIntervalMs: 1000 }]
		const deletedRangeKey = ""

		// Первый вызов: кэша нет — секция уходит, sentAt = now.
		const first = selectEnvSections(sections, undefined, deletedRangeKey, 0)
		expect(first.texts.get("time")).to.equal(body)
		expect(first.cache.sections["time"]?.sentAt).to.equal(0)

		// Интервал ещё не истёк (999 - 0 < 1000) — не отправляем, sentAt не двигаем.
		const before = selectEnvSections(sections, first.cache, deletedRangeKey, 999)
		expect(before.texts.has("time")).to.be.false
		expect(before.cache.sections["time"]?.sentAt).to.equal(0)

		// Интервал истёк ровно (1000 - 0 >= 1000) — отправляем и пишем новый sentAt.
		const after = selectEnvSections(sections, before.cache, deletedRangeKey, 1000)
		expect(after.texts.get("time")).to.equal(body)
		expect(after.cache.sections["time"]?.sentAt).to.equal(1000)
	})
})
