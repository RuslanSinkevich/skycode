import type { SkycodeMessage } from "@shared/ExtensionMessage"
import { describe, expect, it } from "vitest"
import { hasOpenApiRequest } from "./apiRequestActivity"

const request = (ts: number, info: object): SkycodeMessage => ({
	ts, type: "say", say: "api_req_started", text: JSON.stringify(info),
})

describe("hasOpenApiRequest", () => {
	it("uses the latest request, not an incomplete historical record", () => {
		expect(hasOpenApiRequest([request(1, {}), request(2, { cost: 0 })])).toBe(false)
		expect(hasOpenApiRequest([request(1, { cost: 0 }), request(2, {})])).toBe(true)
	})
	it("does not show cancelled or failed requests as active", () => {
		expect(hasOpenApiRequest([request(1, {}), request(2, { cancelReason: "user_cancelled" })])).toBe(false)
		expect(hasOpenApiRequest([request(1, { streamingFailedMessage: "failure" })])).toBe(false)
	})
	it("does not infer activity from missing or invalid metadata", () => {
		expect(hasOpenApiRequest([])).toBe(false)
		expect(hasOpenApiRequest([request(1, {}), { ...request(2, {}), text: "invalid" }])).toBe(false)
		expect(hasOpenApiRequest([{ ...request(1, {}), text: "null" }])).toBe(false)
	})
})
