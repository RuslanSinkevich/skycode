import { expect } from "chai"

import { continuationPrompt } from "../contextManagement"

describe("workflow continuation regression", () => {
	it("preserves the summary text in the continuation prompt", () => {
		expect(continuationPrompt("benchmark state")).to.include("benchmark state")
	})
})
