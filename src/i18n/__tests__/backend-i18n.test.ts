import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { t, setBackendLocale } from "../backend-i18n"
import { formatResponse } from "../../core/prompts/responses"

describe("Backend task error localization", () => {
	it("translates UI errors independently of model-facing error feedback", () => {
		const previous = t("diff.accept") === "Accept" ? "en" : "ru"
		try {
			const detail = "invalid $& $1 path"
			setBackendLocale("en")
			assert.equal(t("task.toolError", { tool: "read_file", error: detail }), "Tool read_file failed: " + detail)
			assert.match(t("task.missingParam", { tool: "read_file", param: "path" }), /read_file.*path/)
			assert.match(t("task.mistakeLimitYolo", { count: 3 }), /3/)
			const englishLimit = t("task.mistakeLimit")
			const modelError = formatResponse.toolError(detail)
			setBackendLocale("ru")
			assert.notEqual(t("task.mistakeLimit"), englishLimit)
			assert.match(t("task.mistakeLimitYolo", { count: 3 }), /3/)
			assert.match(t("task.missingParam", { tool: "read_file", param: "path" }), /read_file.*path/)
			assert.ok(t("task.toolError", { tool: "read_file", error: detail }).endsWith(detail))
			assert.equal(formatResponse.toolError(detail), modelError)
		} finally {
			setBackendLocale(previous)
		}
	})
})
