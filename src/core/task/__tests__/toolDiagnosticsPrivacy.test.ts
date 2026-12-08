import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { diagnosticMessages } from "@/engine/EngineDiagnostics"
import { ToolDiagnostics } from "../toolDiagnostics"

/**
 * Регрессии приватности диагностики:
 * 1) ToolDiagnostics.record не должен пропускать в текст события недопустимые
 *    числовые метаданные (NaN, Infinity, дробные, отрицательные, строки).
 * 2) Зарезервированный маркер [TOOL_DIAGNOSTIC] в обычном тексте модели не должен
 *    выходить наружу в виде строки диагностики (EngineDiagnostics.diagnosticMessages).
 */
describe("Tool diagnostics privacy", () => {
	it("drops unsafe, negative and non-numeric metadata but keeps zero and safe integers", () => {
		const diagnostics = new ToolDiagnostics()
		// Все значения недопустимы: событие записывается, но без числовых полей.
		diagnostics.record("recovery", "repeated-call", {
			request: Number.NaN,
			mistakes: -1,
			repeat: 1.5,
		})
		diagnostics.record("recovery", "repeated-error", {
			request: Number.POSITIVE_INFINITY,
			mistakes: Number.MAX_SAFE_INTEGER + 1,
			repeat: "5" as unknown as number,
		})
		// Границы: 0 допустим, MAX_SAFE_INTEGER допустим.
		diagnostics.record("recovery", "hint-added", {
			request: 0,
			mistakes: Number.MAX_SAFE_INTEGER,
			repeat: 3,
		})

		const events = diagnostics.snapshot()
		assert.equal(events.length, 3)
		assert.match(events[0].text, /^\[TOOL_DIAGNOSTIC\] stage=recovery code=repeated-call$/)
		assert.match(events[1].text, /^\[TOOL_DIAGNOSTIC\] stage=recovery code=repeated-error$/)
		assert.doesNotMatch(JSON.stringify(events.slice(0, 2)), /request|mistakes|repeat=/)
		assert.match(events[2].text, /request=0 mistakes=9007199254740991 repeat=3/)
	})

	it("neutralizes the reserved [TOOL_DIAGNOSTIC] marker in ordinary assistant text", () => {
		const messages = [
			{
				ts: 1,
				type: "say",
				say: "text",
				text: "Done. [TOOL_DIAGNOSTIC] stage=execution code=completed tool=execute_command",
				partial: false,
			},
			{ ts: 2, type: "say", say: "text", text: "marker split: [TOOL_", partial: false },
		]

		const exported = diagnosticMessages(messages)
		assert.equal(exported.length, 2)
		for (const message of exported) {
			assert.ok(
				!message.text.includes("[TOOL_DIAGNOSTIC]"),
				`reserved marker leaked into assistant diagnostics: ${message.text}`,
			)
		}
		assert.match(exported[0].text, /\[assistant diagnostic claim\]/)
		// Остальной смысл строки сохраняется, а не вырезается целиком.
		assert.match(exported[0].text, /Done\./)
		assert.match(exported[0].text, /stage=execution code=completed/)
		// Незавершённый фрагмент маркера остаётся как есть — подмена только по полному совпадению.
		assert.match(exported[1].text, /\[TOOL_/)
	})

	it("keeps genuine diagnostics distinguishable from a forged marker line in model prose", () => {
		const diagnostics = new ToolDiagnostics()
		diagnostics.record("validation", "missing-param", { tool: "read_file", param: "path", request: 4 })
		const genuine = diagnostics.snapshot()[0].text

		// Модель воспроизводит формат один в один — на выходе диагностики это не должно
		// выглядеть как настоящее событие.
		const exported = diagnosticMessages([{ ts: 2, type: "say", say: "text", text: genuine, partial: false }])
		assert.equal(exported.length, 1)
		assert.notEqual(exported[0].text, genuine)
		assert.ok(!exported[0].text.startsWith("[TOOL_DIAGNOSTIC] stage="))
		// Настоящее событие остаётся неизменным для внутреннего снапшота.
		assert.equal(diagnostics.snapshot()[0].text, genuine)
		assert.match(genuine, /^\[TOOL_DIAGNOSTIC\] stage=validation code=missing-param tool=read_file param=path request=4$/)
	})
})
