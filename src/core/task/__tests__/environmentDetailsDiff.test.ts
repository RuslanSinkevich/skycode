import { describe, it } from "mocha"
import "should"
import {
	capTerminalOutput,
	compactEnvironmentHistory,
	ENV_COMPACTION_BATCH_MESSAGES,
	formatEnvState,
	deletedRangeToKey,
	ENV_TIME_INTERVAL_MS,
	type EnvSectionInput,
	selectEnvSections,
} from "../environmentDetailsDiff"

const mk = (visible: string, time = "t"): EnvSectionInput[] => [
	{ key: "visible", body: visible },
	{ key: "time", body: time, minIntervalMs: ENV_TIME_INTERVAL_MS },
	{ key: "mode", body: "ACT", always: true },
]

describe("selectEnvSections", () => {
	it("sends everything on the first turn", () => {
		const { texts } = selectEnvSections(mk("a"), undefined, "", 0)
		;[...texts.keys()].should.eql(["visible", "time", "mode"])
	})

	it("skips unchanged sections but keeps always-sections", () => {
		const first = selectEnvSections(mk("a"), undefined, "", 0)
		const second = selectEnvSections(mk("a"), first.cache, "", 1000)
		;[...second.texts.keys()].should.eql(["mode"])
	})

	it("resends a changed section", () => {
		const first = selectEnvSections(mk("a"), undefined, "", 0)
		const second = selectEnvSections(mk("b"), first.cache, "", 1000)
		;[...second.texts.keys()].should.eql(["visible", "mode"])
	})

	it("resends time after the interval", () => {
		const first = selectEnvSections(mk("a"), undefined, "", 0)
		const second = selectEnvSections(mk("a", "t2"), first.cache, "", ENV_TIME_INTERVAL_MS)
		;[...second.texts.keys()].should.eql(["time", "mode"])
	})

	it("resends everything when the deleted range changed", () => {
		const first = selectEnvSections(mk("a"), undefined, "", 0)
		const second = selectEnvSections(mk("a"), first.cache, deletedRangeToKey([2, 5]), 1000)
		;[...second.texts.keys()].should.eql(["visible", "time", "mode"])
	})

	it("resends a section that disappeared and came back", () => {
		const first = selectEnvSections(mk("a"), undefined, "", 0)
		const gone = selectEnvSections(mk(""), first.cache, "", 1000)
		const back = selectEnvSections(mk("a"), gone.cache, "", 2000)
		back.texts.has("visible").should.be.true()
	})

	it("forceAll resends everything", () => {
		const first = selectEnvSections(mk("a"), undefined, "", 0)
		const second = selectEnvSections(mk("a"), first.cache, "", 1000, true)
		second.texts.size.should.equal(3)
	})
})

describe("capTerminalOutput", () => {
	it("returns short output unchanged", () => {
		capTerminalOutput("a\nb").should.equal("a\nb")
	})

	it("keeps the last lines and reports omitted ones", () => {
		const out = Array.from({ length: 100 }, (_, i) => `l${i}`).join("\n")
		const capped = capTerminalOutput(out)
		capped.split("\n")[0].should.equal("(… 60 earlier lines omitted)")
		capped.endsWith("l99").should.be.true()
		capped.split("\n").length.should.equal(41)
	})

	it("respects the char limit", () => {
		const out = Array.from({ length: 30 }, () => "x".repeat(300)).join("\n")
		capTerminalOutput(out).length.should.be.below(4100)
	})

	it("truncates one huge line", () => {
		const capped = capTerminalOutput("y".repeat(10000))
		capped.length.should.be.below(4100)
	})
})


describe("environment history projection", () => {
	const env = (body: string) => ({ type: "text" as const, text: "<environment_details>\n" + body.trim() + "\n</environment_details>" })
	const user = (body: string, note = "task") => ({ role: "user" as const, content: [{ type: "text" as const, text: note }, env(body)] })
	const assistant = { role: "assistant" as const, content: "response" }
	it("keeps the latest state in the batch and preserves terminal events, tool results and original history", () => {
		const messages = Array.from({ length: ENV_COMPACTION_BATCH_MESSAGES + 1 }, (_, i) =>
			i % 2 === 0 ? user(formatEnvState("mode", "# Current Mode\nmode-" + i) + "\n\n# New Output\nevent-" + i, "request-" + i) : assistant)
		const before = JSON.stringify(messages)
		const projected = compactEnvironmentHistory(messages)
		const rendered = JSON.stringify(projected)
		rendered.includes("mode-0").should.be.false()
		rendered.includes("mode-10").should.be.true()
		rendered.includes("mode-12").should.be.true()
		for (let i = 0; i <= ENV_COMPACTION_BATCH_MESSAGES; i += 2) {
			rendered.includes("event-" + i).should.be.true()
			rendered.includes("request-" + i).should.be.true()
		}
		JSON.stringify(messages).should.equal(before)
		projected.length.should.equal(messages.length)
	})
	it("keeps unchanged state that has no newer replacement", () => {
		const messages = [user(formatEnvState("tabs", "# Open Tabs\nindex.ts")), assistant,
			...Array.from({ length: ENV_COMPACTION_BATCH_MESSAGES - 1 }, (_, i) => i % 2 === 0 ? user(formatEnvState("mode", "ACT")) : assistant)]
		JSON.stringify(compactEnvironmentHistory(messages)).includes("index.ts").should.be.true()
	})
	it("leaves the projected prefix unchanged inside a batch", () => {
		const base = Array.from({ length: ENV_COMPACTION_BATCH_MESSAGES + 1 }, (_, i) =>
			i % 2 === 0 ? user(formatEnvState("mode", "ACT " + i)) : assistant)
		const next = [...base, assistant, user(formatEnvState("mode", "PLAN"))]
		JSON.stringify(compactEnvironmentHistory(next).slice(0, base.length)).should.equal(JSON.stringify(compactEnvironmentHistory(base)))
	})
	it("does not rewrite unmarked legacy environment blocks or user text", () => {
		const original = user("# Current Mode\nACT", 'literal <env_state key="mode">data</env_state>')
		const messages = Array.from({ length: ENV_COMPACTION_BATCH_MESSAGES + 1 }, (_, i) => i % 2 ? assistant : original)
		JSON.stringify(compactEnvironmentHistory(messages)).should.equal(JSON.stringify(messages))
	})
	it("reports disappearing state explicitly once", () => {
		const first = selectEnvSections([{ key: "tabs", body: "a", clearBody: "None" }], undefined, "", 0)
		const gone = selectEnvSections([{ key: "tabs", body: "", clearBody: "None" }], first.cache, "", 1000)
		gone.texts.get("tabs")!.should.equal("None")
		selectEnvSections([{ key: "tabs", body: "", clearBody: "None" }], gone.cache, "", 2000).texts.has("tabs").should.be.false()
	})
})

describe("current mode and critical rules", () => {
	it("only sends unchanged critical rules once and refreshes after history changes", () => {
		const items = [{ key: "mode", body: "ACT" }, { key: "criticalRules", body: "Explicit approval required" }]
		const first = selectEnvSections(items, undefined, "", 0)
		selectEnvSections(items, first.cache, "", 1).texts.size.should.equal(0)
		const changed = selectEnvSections([{ ...items[0], body: "PLAN" }, items[1]], first.cache, "", 2)
		changed.texts.get("mode")!.should.equal("PLAN")
		selectEnvSections(items, first.cache, "new-history", 3).texts.size.should.equal(2)
	})
})
