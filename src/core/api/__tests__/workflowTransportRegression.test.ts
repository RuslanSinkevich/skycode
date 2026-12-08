import { expect } from "chai"

import { resolveNativeToolCalls } from "../tool-protocol"

describe("workflow transport regression", () => {
	it("disables native tool calls when provider info is missing", () => {
		expect(resolveNativeToolCalls(undefined, true)).to.equal(false)
	})
})
