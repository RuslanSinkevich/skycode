import { expect } from "chai"

import { selectEnvSections } from "../environmentDetailsDiff"

describe("selectEnvSections: явная очистка после сжатия истории", () => {
	it("сообщает об исчезновении секции и убирает её из кэша, когда сменился deletedRange", () => {
		const first = selectEnvSections([{ key: "tabs", body: "a", clearBody: "None" }], undefined, "", 0)
		const second = selectEnvSections([{ key: "tabs", body: "", clearBody: "None" }], first.cache, "2-5", 1)

		expect(second.texts.get("tabs")).to.equal("None")
		expect(second.cache.sections.tabs).to.equal(undefined)
	})

	it("не отправляет очистку повторно, когда секция уже исчезла", () => {
		const first = selectEnvSections([{ key: "tabs", body: "a", clearBody: "None" }], undefined, "", 0)
		const second = selectEnvSections([{ key: "tabs", body: "", clearBody: "None" }], first.cache, "2-5", 1)
		const third = selectEnvSections([{ key: "tabs", body: "", clearBody: "None" }], second.cache, "2-5", 2)

		expect(third.texts.has("tabs")).to.equal(false)
	})
})
