import { describe, it } from "mocha"
import "should"
import * as path from "path"
import { formatResults, limitNote, resolveRipgrepRun, timeoutNote } from "../index"

describe("resolveRipgrepRun", () => {
	it("keeps matches even when stderr is non-empty", () => {
		const run = resolveRipgrepRun({ output: "{}\n", errorOutput: "permission denied", exitCode: 0 })
		run.should.deepEqual({ output: "{}\n", timedOut: false, incomplete: false })
	})
	it("exit 0 is a complete result", () => {
		resolveRipgrepRun({ output: "{}\n", errorOutput: "", exitCode: 0 }).should.deepEqual({ output: "{}\n", timedOut: false, incomplete: false })
	})
	it("exit 1 with no output means no matches, not an error", () => {
		resolveRipgrepRun({ output: "", errorOutput: "", exitCode: 1 }).should.deepEqual({ output: "", timedOut: false, incomplete: false })
	})
	it("keeps partial output on timeout", () => {
		resolveRipgrepRun({ output: "{}\n", errorOutput: "", stoppedIntentionally: "timeout" }).should.deepEqual({
			output: "{}\n",
			timedOut: true,
			incomplete: true,
		})
	})
	it("empty output on timeout is not an error", () => {
		resolveRipgrepRun({ output: "", errorOutput: "", stoppedIntentionally: "timeout" }).should.deepEqual({ output: "", timedOut: true, incomplete: true })
	})
	it("output limit keeps collected lines and marks results partial", () => {
		resolveRipgrepRun({ output: "{}\n{}\n", errorOutput: "", exitCode: null, signal: "SIGTERM", stoppedIntentionally: "limit" }).should.deepEqual({
			output: "{}\n{}\n",
			timedOut: false,
			incomplete: true,
		})
	})
	it("exit 2 with collected output is partial, not thrown", () => {
		const run = resolveRipgrepRun({ output: "{}\n", errorOutput: "some file unreadable", exitCode: 2 })
		run.output.should.equal("{}\n")
		run.incomplete.should.be.true()
		run.timedOut.should.be.false()
		;(run.warning ?? "").should.match(/exited with code 2/)
	})
	it("exit 2 without output throws with stderr text", () => {
		;(() => resolveRipgrepRun({ output: "", errorOutput: "regex parse error", exitCode: 2 })).should.throw(/regex parse error/)
	})
	it("unexpected signal without output throws", () => {
		;(() => resolveRipgrepRun({ output: "", errorOutput: "", exitCode: null, signal: "SIGKILL" })).should.throw(/SIGKILL/)
	})
	it("unexpected signal with output is partial, not thrown", () => {
		const run = resolveRipgrepRun({ output: "{}\n", errorOutput: "", exitCode: null, signal: "SIGKILL" })
		run.output.should.equal("{}\n")
		run.incomplete.should.be.true()
		;(run.warning ?? "").should.match(/SIGKILL/)
	})
	it("throws on process error without output", () => {
		;(() => resolveRipgrepRun({ output: "", errorOutput: "", processError: "ENOENT" })).should.throw(/ENOENT/)
	})
	it("process error with output is partial, not thrown", () => {
		const run = resolveRipgrepRun({ output: "{}\n", errorOutput: "", processError: "spawn EACCES", exitCode: null })
		run.incomplete.should.be.true()
		;(run.warning ?? "").should.match(/EACCES/)
	})
	it("timeout note mentions 45s", () => {
		timeoutNote().should.containEql("45s")
	})
	it("limit note mentions the result limit", () => {
		limitNote().should.containEql("300")
	})
})

describe("formatResults", () => {
	it("prefixes every line with its real line number", () => {
		const cwd = path.resolve("/repo")
		const output = formatResults(
			[{ filePath: path.join(cwd, "a.cs"), line: 253, column: 0, match: "x = 1\n", beforeContext: ["{\n"], afterContext: ["}\n"] }],
			cwd,
		)
		output.should.equal("Found 1 result.\n\na.cs\n│----\n│   252|{\n│   253|x = 1\n│   254|}\n│----")
	})
})
