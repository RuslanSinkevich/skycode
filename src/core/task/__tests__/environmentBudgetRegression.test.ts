import { expect } from "chai"
import { type EnvSectionCache, selectEnvSections } from "../environmentDetailsDiff"

describe("Environment budget regressions", () => {
	it("keeps the previous cache immutable when a state changes", () => {
		const first = selectEnvSections([{ key: "mode", body: "ACT" }], undefined, "", 0)
		const previous = JSON.stringify(first.cache)
		const next = selectEnvSections([{ key: "mode", body: "PLAN" }], first.cache, "", 1)
		expect(next.texts.get("mode")).to.equal("PLAN")
		expect(JSON.stringify(first.cache)).to.equal(previous)
	})

	it("resends an unchanged minIntervalMs section when forceAll is set", () => {
		const section = { key: "time", body: "08.12.2026, 5:00 PM", minIntervalMs: 1_000 }
		const prev: EnvSectionCache = { deletedRangeKey: "", sections: { time: { body: section.body, sentAt: 0 } } }

		// Без forceAll интервал ещё не истёк — секция не отправляется.
		expect(selectEnvSections([section], prev, "", 500).texts.has("time")).to.equal(false)

		// forceAll пересылает неизменную секцию и обновляет sentAt на переданный now.
		const forced = selectEnvSections([section], prev, "", 500, true)
		expect(forced.texts.get("time")).to.equal(section.body)
		expect(forced.cache.sections.time?.sentAt).to.equal(500)
	})
})
