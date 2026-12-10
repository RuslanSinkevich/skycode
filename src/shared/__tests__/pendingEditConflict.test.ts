import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { getPendingEditConflictFile } from "../pendingEditConflict"

describe("Pending edit conflict display", () => {
	const conflict =
		"Cannot edit example.ts: 1 pending change(s) there are owned by another task (taskId: external-owner), not this task (taskId: external-current). Work on another file or ask the user to resolve the pending changes first."

	it("recognizes the ownership guard with localized tool error prefixes", () => {
		assert.equal(getPendingEditConflictFile(conflict), "example.ts")
		assert.equal(getPendingEditConflictFile("Tool error replace_in_file: " + conflict), "example.ts")
		// allow-any-unicode-next-line
		assert.equal(getPendingEditConflictFile("Ошибка инструмента replace_in_file: " + conflict), "example.ts")
		assert.equal(getPendingEditConflictFile(conflict.replace("example.ts: 1", "C:\\work\\file with spaces.json: 12")), "C:\\work\\file with spaces.json")
	})
	it("does not classify ordinary tool, permission or API errors as ownership conflicts", () => {
		for (const message of [undefined, "", "Cannot edit example.ts: Permission denied", "API error: owned by another task", "Unexpected failure: " + conflict + " Additional error"]) {
			assert.equal(getPendingEditConflictFile(message), undefined)
		}
	})
})
