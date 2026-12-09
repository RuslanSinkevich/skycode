import { describe, expect, it } from "vitest"
import { hasBackgroundCommandForSession } from "./backgroundCommandActivity"

describe("background command ownership", () => {
	const state = {
		backgroundCommandRunning: true,
		backgroundCommandTaskId: "task-a",
		currentSessionId: "session-a",
		tabs: [{ id: "session-a", taskId: "task-a" }, { id: "session-b", taskId: "task-b" }],
	}
	it("shows command activity only for its owning session", () => {
		expect(hasBackgroundCommandForSession(state)).toBe(true)
		expect(hasBackgroundCommandForSession({ ...state, currentSessionId: "session-b" })).toBe(false)
	})
	it("does not infer ownership when a task or session is absent", () => {
		expect(hasBackgroundCommandForSession({ ...state, backgroundCommandTaskId: undefined })).toBe(false)
		expect(hasBackgroundCommandForSession({ ...state, currentSessionId: undefined })).toBe(false)
		expect(hasBackgroundCommandForSession({ ...state, tabs: [] })).toBe(false)
		expect(hasBackgroundCommandForSession({ ...state, backgroundCommandRunning: false })).toBe(false)
	})
	it("does not retain activity if the tab gets a different task", () => {
		expect(hasBackgroundCommandForSession({ ...state, tabs: [{ id: "session-a", taskId: "new-task" }] })).toBe(false)
	})
})
