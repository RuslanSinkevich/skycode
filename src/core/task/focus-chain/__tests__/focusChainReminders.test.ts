import { describe, it } from "mocha"
import "should"
import { TaskState } from "../../TaskState"
import { FocusChainManager } from "../index"

const make = (state: TaskState, mode: "act" | "plan" = "act") =>
	new FocusChainManager({
		taskId: "t",
		taskState: state,
		getMode: () => mode,
		stateManager: {} as any,
		postStateToWebview: async () => {},
		say: async () => undefined,
		focusChainSettings: { enabled: true, remindSkycodeInterval: 6 } as any,
	})

describe("FocusChainManager reminders", () => {
	it("restores the full checklist after history changes without verbose repeated instructions", () => {
		const state = new TaskState()
		state.apiRequestCount = 1
		state.currentFocusChainChecklist = "- [x] inspected\n- [ ] implement"
		const m = make(state)
		const first = m.generateFocusChainInstructions()
		first.should.containEql("- [ ] implement")
		first.length.should.be.below(400)
		state.apiRequestCount = 8
		const second = m.generateFocusChainInstructions()
		second.should.containEql("1/2 done")
		second.should.not.containEql("- [ ] implement")
		state.historyGeneration++
		m.generateFocusChainInstructions().should.containEql("- [ ] implement")
	})

	it("short reminder reports progress", () => {
		const state = new TaskState()
		state.apiRequestCount = 5
		state.currentFocusChainChecklist = "- [x] a\n- [ ] b"
		const m = make(state)
		m.generateFocusChainInstructions()
		m.generateFocusChainInstructions().should.containEql("1/2 done")
	})

	it("throttles no-list reminders to once per 6 requests", () => {
		const state = new TaskState()
		const m = make(state)
		state.apiRequestCount = 1
		m.shouldIncludeFocusChainInstructions().should.be.true()
		m.generateFocusChainInstructions()
		state.apiRequestCount = 2
		m.shouldIncludeFocusChainInstructions().should.be.false()
		state.apiRequestCount = 7
		m.shouldIncludeFocusChainInstructions().should.be.true()
	})
})
