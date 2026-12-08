import { describe, it } from "mocha"
import assert from "node:assert/strict"
import { ToolRecoveryTracker } from "../toolRecovery"
import { formatResponse } from "../../prompts/responses"

const failure = (reason: string) => "The tool execution failed with the following error:\n<error>\n" + reason + "\n</error>"

describe("Tool recovery feedback", () => {
	it("leaves successful results unchanged", () => {
		const tracker = new ToolRecoveryTracker()
		assert.equal(tracker.enrich("file content", "read_file", "a.ts"), "file content")
	})
	it("guides lightweight mode without suggesting the blocked tool", () => {
		const result = new ToolRecoveryTracker().enrich(failure("Tool 'replace_in_file' is not available in lightweight mode"), "replace_in_file", "a.ts", true)
		assert.match(result, /replace_text\(path, query, replace\)/)
		assert.match(result, /Do not use blocked tools/)
	})
	it("escalates repeated failures but isolates task instances and targets", () => {
		const tracker = new ToolRecoveryTracker()
		const error = failure("Missing value for required parameter 'path'")
		assert.doesNotMatch(tracker.enrich(error, "read_file", "a.ts"), /failure has repeated/)
		assert.match(tracker.enrich(error, "read_file", "a.ts"), /failure has repeated/)
		assert.doesNotMatch(tracker.enrich(error, "read_file", "b.ts"), /failure has repeated/)
		assert.doesNotMatch(new ToolRecoveryTracker().enrich(error, "read_file", "a.ts"), /failure has repeated/)
		tracker.enrich("ok", "read_file", "a.ts")
		assert.doesNotMatch(tracker.enrich(error, "read_file", "a.ts"), /failure has repeated/)
	})
	it("does not suggest bypassing foreign edit ownership or permissions", () => {
		const tracker = new ToolRecoveryTracker()
		assert.match(tracker.enrich(failure("Cannot edit: owned by another task"), "replace_text", "a.ts"), /Do not try another writer/)
		assert.match(tracker.enrich(failure("Permission denied"), "write_to_file", "a.ts"), /Do not retry via a different tool to evade it/)
	})
	it("suggests verification for an already-applied change and exact matches for diff errors", () => {
		const tracker = new ToolRecoveryTracker()
		assert.match(tracker.enrich(failure("No changes were made to the file"), "replace_text", "a.ts"), /already present/)
		assert.match(tracker.enrich(failure("SEARCH block could not be found"), "replace_in_file", "a.ts"), /short unique match/)
	})
	it("classifies a missing file as file-not-found and tells the model to verify the path", () => {
		const tracker = new ToolRecoveryTracker()
		const observed: string[] = []
		const result = tracker.enrich(
			failure("File not found: src/core/task/does-not-exist.ts"),
			"read_file",
			"src/core/task/does-not-exist.ts",
			false,
			kind => observed.push(kind),
		)
		assert.deepEqual(observed, ["file-not-found"])
		assert.match(result, /\[RECOVERY\][\s\S]*Confirm the real location first \(list_files, glob or search_files\)/)
		assert.match(result, /do not resend the same path unchanged/)
		// The hint is generic guidance: it must not echo the bad path back to the model.
		assert.doesNotMatch(result.slice(result.indexOf("[RECOVERY]")), /does-not-exist/)
	})
	it("keeps SEARCH/REPLACE 'not found in the file' as a match problem, not a missing file", () => {
		const observed: string[] = []
		const report = (kind: string) => observed.push(kind)
		new ToolRecoveryTracker().enrich(failure('The SEARCH block: foo\n...does not match content in the file'), "replace_in_file", "a.ts", false, report)
		new ToolRecoveryTracker().enrich(failure("SEARCH block v1 not found in the file"), "replace_in_file", "a.ts", false, report)
		assert.deepEqual(observed, ["match", "match"])
	})
	it("gives native JSON guidance without XML syntax", () => {
		const message = formatResponse.missingToolParameterError("path", "read_file", true)
		assert.match(message, /valid JSON arguments/)
		assert.match(message, /'path'/)
		assert.doesNotMatch(message, /<read_file>/)
		assert.match(formatResponse.noToolsUsed(true), /attempt_completion with result/)
	})
	it("retains complete XML guidance for XML models", () => {
		const message = formatResponse.missingToolParameterError("path", "read_file", false)
		assert.match(message, /<read_file>/)
		assert.match(message, /<path>actual value<\/path>/)
		assert.match(message, /ALL required parameters/)
	})

})
