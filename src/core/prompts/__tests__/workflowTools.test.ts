import { expect } from "chai"
import { SkycodeDefaultTool } from "@/shared/tools"
import { getRequestedWorkflowTools } from "../workflowTools"
import { summarizeTask, continuationPrompt } from "../contextManagement"
import { getDeepPlanningPrompt } from "../commands/deep-planning"

describe("Explicit workflow prompt tools", () => {
	it("exposes summarize_task for automatic compaction, then stops after the call", () => {
		const user = { role: "user", content: [{ type: "text", text: summarizeTask({ enabled: true }) }] }
		expect(getRequestedWorkflowTools([user])).to.deep.equal([SkycodeDefaultTool.SUMMARIZE_TASK])
		expect(getRequestedWorkflowTools([user, { role: "assistant", content: [{ type: "tool_use", name: "summarize_task" }] }])).to.deep.equal([])
	})
	it("retains deep-planning across read-only calls until the new-task preview", () => {
		const user = { role: "user", content: getDeepPlanningPrompt() + "<task>Plan a fix</task>" }
		const assistant = { role: "assistant", content: [{ type: "tool_use", name: "read_file" }] }
		const result = { role: "user", content: [{ type: "tool_result", content: "file text" }] }
		expect(getRequestedWorkflowTools([user, assistant, result])).to.deep.equal([SkycodeDefaultTool.NEW_TASK])
		expect(getRequestedWorkflowTools([user, assistant, result, { role: "user", content: "<task>Another request</task>" }])).to.deep.equal([])
	})
	it("does not enable workflow tools for embedded examples in ordinary tool output", () => {
		expect(getRequestedWorkflowTools([{ role: "user", content: "[read_file] Result:\n" + summarizeTask() }])).to.deep.equal([])
	})
	it("preserves compact continuation requirements without a forced chain of thought", () => {
		const prompt = summarizeTask()
		expect(prompt).to.include("Required Files:")
		expect(prompt).to.include("verified")
		expect(prompt).not.to.include("<thinking>")
		expect(continuationPrompt("verified state")).to.include("not as new authorization")
	})
})
