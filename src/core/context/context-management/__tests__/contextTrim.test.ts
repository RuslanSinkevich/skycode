import { Anthropic } from "@anthropic-ai/sdk"
import { expect } from "chai"
import { ContextManager } from "../ContextManager"
import {
	findDoneStepIndices,
	findLedgerEntries,
	formatLedger,
	labelFor,
	nextLabelNumber,
	parseReleaseParam,
	resolveReleases,
	findRereadPaths,
	findTrimCandidates,
	levelFor,
	parseToolResult,
	shouldApplyBatch,
	TRIM_STUB_PREFIX,
	TrimLevel,
} from "../contextTrim"

type Msg = Anthropic.Messages.MessageParam

const big = (n: number, ch = "x") => `${ch.repeat(80)}\n`.repeat(n)
const result = (header: string, body: string) => ({ type: "text" as const, text: `${header} Result:\n${body}` })
const user = (...blocks: Anthropic.Messages.ContentBlockParam[]): Msg => ({ role: "user", content: blocks })
const assistant = (text = "ok"): Msg => ({ role: "assistant", content: [{ type: "text", text }] })

/** Задача + ответ + пары (результаты, ответ ассистента) + хвост из 3 «пустых» ходов, чтобы блоки не попали под защиту */
function history(...userTurns: Msg[]): Msg[] {
	const msgs: Msg[] = [user({ type: "text", text: "<task>сделай</task>" }), assistant()]
	for (const u of userTurns) {
		msgs.push(u, assistant())
	}
	for (let i = 0; i < 3; i++) {
		msgs.push(user({ type: "text", text: "[attempt_completion] Result:\nok" }), assistant())
	}
	return msgs
}

const find = (msgs: Msg[], level: TrimLevel, excludedPaths?: Set<string>) =>
	findTrimCandidates(msgs, { level, startIndex: 2, isTouched: () => false, excludedPaths })

describe("contextTrim", () => {
	describe("parseToolResult", () => {
		it("разбирает инструмент и цель", () => {
			expect(parseToolResult("[read_file for 'src/a.ts'] Result:\nbody")).to.include({
				tool: "read_file",
				target: "src/a.ts",
			})
			expect(parseToolResult("[search_files for 'foo' in '*.ts'] Result:\n")).to.include({
				tool: "search_files",
				target: "foo",
			})
			expect(parseToolResult("[codebase search for 'q'] Result:\n")).to.include({ tool: "codebase search", target: "q" })
			expect(parseToolResult("просто текст")).to.equal(null)
		})
	})

	describe("levelFor / shouldApplyBatch", () => {
		it("пороги считаются от T", () => {
			expect(levelFor(50, 100)).to.equal(TrimLevel.NONE)
			expect(levelFor(60, 100)).to.equal(TrimLevel.SOFT)
			expect(levelFor(85, 100)).to.equal(TrimLevel.HARD)
			expect(levelFor(100, 100)).to.equal(TrimLevel.LIMIT)
		})

		it("пачка: сразу при пересечении вверх, иначе раз в 5 запросов, мелочь не стоит сброса кэша", () => {
			expect(
				shouldApplyBatch({ level: TrimLevel.HARD, lastLevel: TrimLevel.SOFT, requestsSinceLast: 1, savedTokens: 5000 }),
			).to.equal(true)
			expect(
				shouldApplyBatch({ level: TrimLevel.HARD, lastLevel: TrimLevel.HARD, requestsSinceLast: 1, savedTokens: 5000 }),
			).to.equal(false)
			expect(
				shouldApplyBatch({ level: TrimLevel.HARD, lastLevel: TrimLevel.HARD, requestsSinceLast: 5, savedTokens: 5000 }),
			).to.equal(true)
			expect(
				shouldApplyBatch({ level: TrimLevel.HARD, lastLevel: TrimLevel.SOFT, requestsSinceLast: 9, savedTokens: 500 }),
			).to.equal(false)
			expect(
				shouldApplyBatch({ level: TrimLevel.LIMIT, lastLevel: TrimLevel.LIMIT, requestsSinceLast: 0, savedTokens: 500 }),
			).to.equal(true)
			expect(
				shouldApplyBatch({ level: TrimLevel.NONE, lastLevel: TrimLevel.NONE, requestsSinceLast: 9, savedTokens: 9000 }),
			).to.equal(false)
		})
	})

	describe("findTrimCandidates", () => {
		it("NONE ничего не трогает", () => {
			const msgs = history(user(result("[read_file for 'a.ts']", big(50))), user(result("[read_file for 'a.ts']", big(50))))
			expect(find(msgs, TrimLevel.NONE)).to.have.length(0)
		})

		it("R1: старое чтение перекрыто новым полным чтением", () => {
			const msgs = history(
				user(result("[read_file for 'src/a.ts']", big(50))),
				user(result("[read_file for 'C:\\p\\src\\a.ts']", big(50))),
			)
			const c = find(msgs, TrimLevel.SOFT)
			expect(c).to.have.length(1)
			expect(c[0]).to.include({ messageIndex: 2, rule: "stale-read" })
			expect(c[0].replacement).to.include(TRIM_STUB_PREFIX)
			expect(c[0].replacement.startsWith("[read_file for 'src/a.ts'] Result:")).to.equal(true)
			expect(c[0].tokensAfter).to.be.lessThan(c[0].tokensBefore)
		})

		it("R1: частичное чтение другого диапазона не перекрывает", () => {
			const msgs = history(
				user(result("[read_file for 'a.ts']", `${big(50)}[File has 900 lines; showing 1-100.]`)),
				user(result("[read_file for 'a.ts']", `${big(50)}[File has 900 lines; showing 200-300.]`)),
			)
			expect(find(msgs, TrimLevel.HARD)).to.have.length(0)
		})

		it("R1: заглушка «не изменился» не перекрывает чтение — модель на него опирается", () => {
			const msgs = history(
				user(result("[read_file for 'a.ts']", big(50))),
				user(
					result(
						"[read_file for 'a.ts']",
						"[File unchanged since you read it earlier in this conversation (50 lines).]",
					),
				),
			)
			expect(find(msgs, TrimLevel.HARD)).to.have.length(0)
		})

		it("правка: со сниппетом — только на HARD, с полным эхом — уже на SOFT, с ошибкой — никогда", () => {
			const snippet = history(
				user(result("[read_file for 'a.ts']", big(50))),
				user(result("[replace_in_file for 'a.ts']", "ok (File has 900 lines; only the changed parts are shown. ...)")),
			)
			expect(find(snippet, TrimLevel.SOFT)).to.have.length(0)
			expect(find(snippet, TrimLevel.HARD)[0]).to.include({ rule: "edited-read" })

			const full = history(
				user(result("[read_file for 'a.ts']", big(50))),
				user(result("[write_to_file for 'a.ts']", '<final_file_content path="a.ts">...</final_file_content>')),
			)
			expect(find(full, TrimLevel.SOFT)[0]).to.include({ rule: "stale-read" })

			const failed = history(
				user(result("[read_file for 'a.ts']", big(50))),
				user(
					result(
						"[replace_in_file for 'a.ts']",
						"The tool execution failed with the following error:\n<error>x</error>",
					),
				),
			)
			expect(find(failed, TrimLevel.HARD)).to.have.length(0)
		})

		it("R2/R3: старый вывод команд и поиска — только на HARD и только старше 6 ходов", () => {
			const fresh: Msg[] = [
				user({ type: "text", text: "<task>t</task>" }),
				assistant(),
				user(result("[execute_command for 'npm test']", big(200))),
				assistant(),
			]
			for (let i = 0; i < 5; i++) {
				fresh.push(user(result("[attempt_completion]", "ok")), assistant())
			}
			expect(find(fresh, TrimLevel.HARD)).to.have.length(0)

			const old = [...fresh]
			for (let i = 0; i < 3; i++) {
				old.push(user(result("[attempt_completion]", "ok")), assistant())
			}
			old.splice(4, 0, user(result("[search_files for 'foo' in '*.ts']", big(40))), assistant())
			expect(find(old, TrimLevel.SOFT)).to.have.length(0)
			const c = find(old, TrimLevel.HARD)
			expect(c.map((x) => x.rule).sort()).to.deep.equal(["old-output", "old-search"])
			const output = c.find((x) => x.rule === "old-output")!
			expect(output.replacement).to.include("lines in between removed")
		})

		it("последние 3 хода, сообщения пользователя и тронутые блоки не трогаются", () => {
			const msgs: Msg[] = [
				user({ type: "text", text: "<task>t</task>" }),
				assistant(),
				user(result("[read_file for 'a.ts']", big(50)), { type: "text", text: `<feedback>${big(50)}</feedback>` }),
				assistant(),
				user(result("[read_file for 'a.ts']", big(50))),
				assistant(),
			]
			// старое чтение в защищённом хвосте
			expect(find(msgs, TrimLevel.HARD)).to.have.length(0)
			const longer = history(...msgs.slice(2).filter((m) => m.role === "user"))
			expect(find(longer, TrimLevel.HARD)).to.have.length(1)
			expect(
				findTrimCandidates(longer, { level: TrimLevel.HARD, startIndex: 2, isTouched: (m, b) => m === 2 && b === 0 }),
			).to.have.length(0)
		})

		it("исключённые пути не трогаются", () => {
			const msgs = history(
				user(result("[read_file for 'src/a.ts']", big(50))),
				user(result("[read_file for 'src/a.ts']", big(50))),
			)
			expect(find(msgs, TrimLevel.HARD, new Set(["src/a.ts"]))).to.have.length(0)
		})

		it("R4: чтение внутри закрытого шага плана", () => {
			const msgs: Msg[] = [
				user({ type: "text", text: "<task>t</task>" }),
				assistant("<task_progress>\n- [ ] шаг 1\n- [ ] шаг 2\n</task_progress>"),
				user(result("[read_file for 'a.ts']", big(50))),
				assistant("<task_progress>\n- [x] шаг 1\n- [ ] шаг 2\n</task_progress>"),
			]
			for (let i = 0; i < 4; i++) {
				msgs.push(user(result("[attempt_completion]", "ok")), assistant())
			}
			expect(findDoneStepIndices(msgs)).to.deep.equal([3])
			expect(find(msgs, TrimLevel.SOFT)).to.have.length(0)
			expect(find(msgs, TrimLevel.HARD)[0]).to.include({ rule: "done-step", messageIndex: 2 })
		})
	})

	describe("findRereadPaths", () => {
		it("файл, перечитанный вскоре после подрезки, исключается", () => {
			const msgs = history(
				user(result("[read_file for 'a.ts']", big(5))),
				user(result("[read_file for 'src/a.ts']", big(5))),
			)
			const record = {
				messageIndex: 2,
				blockIndex: 0,
				rule: "stale-read" as const,
				tool: "read_file",
				target: "a.ts",
				historyLength: 3,
			}
			expect([...findRereadPaths(msgs, [record])]).to.deep.equal(["a.ts"])
			expect(findRereadPaths(msgs, [{ ...record, historyLength: 40 }]).size).to.equal(0)
		})
	})

	describe("ContextManager: применение и «Вернуть»", () => {
		const taskDir = require("fs").mkdtempSync(require("path").join(require("os").tmpdir(), "skycode-trim-"))

		it("подрезка видна в сообщениях для модели, «Вернуть» возвращает исходный текст и защищает блок", async () => {
			const cm = new ContextManager()
			const msgs = history(user(result("[read_file for 'a.ts']", big(50))), user(result("[read_file for 'a.ts']", big(50))))
			const original = (msgs[2].content as any)[0].text
			const candidates = cm.findTrimCandidates(msgs, undefined, TrimLevel.SOFT)
			expect(candidates).to.have.length(1)
			await cm.applyTrimBatch(candidates, msgs.length, 1000, taskDir)

			const trimmed = cm.getTruncatedMessages(msgs, undefined)
			expect((trimmed[2].content as any)[0].text).to.include(TRIM_STUB_PREFIX)
			expect((msgs[2].content as any)[0].text).to.equal(original)
			expect(cm.getTrimRecords()).to.have.length(1)
			expect(cm.findTrimCandidates(msgs, undefined, TrimLevel.HARD)).to.have.length(0)

			expect(await cm.undoTrimBatch(1000, taskDir)).to.equal(1)
			expect((cm.getTruncatedMessages(msgs, undefined)[2].content as any)[0].text).to.equal(original)
			expect(cm.getTrimRecords()).to.have.length(0)
			expect(cm.findTrimCandidates(msgs, undefined, TrimLevel.HARD)).to.have.length(0)
			expect(await cm.undoTrimBatch(1000, taskDir)).to.equal(0)
		})
	})

	describe("этапы 2–3: метки, список и release", () => {
		const labeled = (n: number, header: string, body: string) => result(header, `[ctx:r${n} · 2.0k]\n${body}`)
		const opts = { startIndex: 2, isTouched: () => false }

		it("метка только у крупного результата, номер продолжает историю", () => {
			expect(labelFor("мало", 1)).to.equal(undefined)
			expect(labelFor(big(100), 7)).to.match(/^\[ctx:r7 · [\d.]+k\]$/)
			const msgs = history(
				user(labeled(3, "[read_file for 'a.ts']", big(50))),
				user(labeled(12, "[read_file for 'b.ts']", big(50))),
			)
			expect(nextLabelNumber(msgs)).to.equal(13)
			expect(nextLabelNumber([])).to.equal(1)
		})

		it("метка не мешает разбору результата и правилам", () => {
			const parsed = parseToolResult(
				"[read_file for 'a.ts'] Result:\n[ctx:r4 · 2.0k]\n[File unchanged since you read it earlier]",
			)
			expect(parsed).to.include({ label: "r4", tool: "read_file" })
			expect(parsed!.body.startsWith("[File unchanged")).to.equal(true)
		})

		it("release: разные написания, дубли, лимит", () => {
			expect(parseReleaseParam("r12: parse() вызывает validate(); r18; [ctx:r3] — тесты зелёные")).to.deep.equal([
				{ id: "r12", note: "parse() вызывает validate()" },
				{ id: "r18", note: undefined },
				{ id: "r3", note: "тесты зелёные" },
			])
			expect(parseReleaseParam("r1; r1: x")).to.have.length(1)
			expect(parseReleaseParam(Array.from({ length: 15 }, (_, i) => `r${i}`).join(";"))).to.have.length(10)
			expect(parseReleaseParam("мусор")).to.have.length(0)
		})

		it("release заменяет блок заметкой и в последних ходах; ждёт только последнее сообщение", () => {
			const msgs = history(
				user(labeled(1, "[read_file for 'a.ts']", big(50))),
				user(labeled(2, "[replace_in_file for 'a.ts']", big(50))),
			)
			msgs.splice(msgs.length - 2, 0, user(labeled(3, "[execute_command for 'npm test']", big(50))), assistant())
			msgs.push(user(labeled(4, "[read_file for 'd.ts']", big(50))))
			const r = resolveReleases(
				msgs,
				[{ id: "r1", note: "a.ts validates form state" }, { id: "r2" }, { id: "r3", note: "npm test reported no failures" }, { id: "r4", note: "d.ts maps form fields" }, { id: "r99" }],
				opts,
			)
			expect(r.candidates.map((c) => c.messageIndex > 0 && c.rule)).to.deep.equal(["released", "released"])
			expect(r.candidates[0]).to.include({ rule: "released", note: "a.ts validates form state" })
			expect(r.candidates[0].replacement).to.include("Your note: a.ts validates form state")
			expect(r.candidates[0].replacement).to.include("r1")
			expect(r.waiting.map((x) => x.id)).to.deep.equal(["r4"])
			expect(r.dropped.map((x) => x.id).sort()).to.deep.equal(["r2", "r99"])
		})

		it("rejects release without a useful reminder or after a recent reread", () => {
			const msgs = history(user(labeled(1, "[read_file for 'a.ts']", big(50))))
			for (const note of [undefined, "", "прочитан", "not needed"]) {
				const r = resolveReleases(msgs, [{ id: "r1", note }], opts)
				expect(r.candidates).to.have.length(0)
				expect(r.dropped).to.have.length(1)
			}
			const guarded = { ...opts, excludedPaths: new Set(["a.ts"]) }
			const r = resolveReleases(msgs, [{ id: "r1", note: "a.ts validates form state" }], guarded)
			expect(r.candidates).to.have.length(0)
			expect(r.dropped).to.have.length(1)
			expect(findLedgerEntries(msgs, guarded)).to.have.length(0)
		})

		it("список: крупные помеченные блоки без правок и хвоста, по убыванию", () => {
			const msgs = history(
				user(labeled(1, "[read_file for 'a.ts']", big(30))),
				user(labeled(2, "[read_file for 'b.ts']", big(90))),
				user(labeled(3, "[write_to_file for 'c.ts']", big(90))),
			)
			const entries = findLedgerEntries(msgs, opts)
			expect(entries.map((e) => e.id)).to.deep.equal(["r2", "r1"])
			expect(findLedgerEntries(msgs, { ...opts, exclude: new Set(["r2"]) }).map((e) => e.id)).to.deep.equal(["r1"])
			const text = formatLedger(entries, 60_000, 100_000)
			expect(text).to.include("# Context")
			expect(text).to.include("- r2 read_file b.ts")
			expect(text).to.include("release=")
			expect(formatLedger([], 1, 1)).to.equal("")
		})

		it("ContextManager: release применяется и снимается «Вернуть» как обычная пачка", async () => {
			const taskDir = require("fs").mkdtempSync(require("path").join(require("os").tmpdir(), "skycode-trim-"))
			const cm = new ContextManager()
			const msgs = history(user(labeled(1, "[read_file for 'a.ts']", big(50))))
			const r = cm.resolveReleases(msgs, undefined, [{ id: "r1", note: "a.ts validates form state" }])
			await cm.applyTrimBatch(r.candidates, msgs.length, 2000, taskDir)
			expect((cm.getTruncatedMessages(msgs, undefined)[2].content as any)[0].text).to.include("Your note: a.ts validates form state")
			expect(cm.findLedgerEntries(msgs, undefined)).to.have.length(0)
			expect(await cm.undoTrimBatch(2000, taskDir)).to.equal(1)
			expect(cm.resolveReleases(msgs, undefined, [{ id: "r1" }]).dropped).to.have.length(1)
		})
	})
})
