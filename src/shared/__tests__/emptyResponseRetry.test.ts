import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { planEmptyResponseRetry, shouldShowRetryErrorDetails } from "../emptyResponseRetry"

describe("Empty response retry policy", () => {
	it("allows only two automatic retries, with 2s and 4s delays", () => {
		assert.deepEqual(planEmptyResponseRetry(0), {
			reason: "empty_response", attempt: 2, maxAttempts: 3, delaySeconds: 2, failed: false,
		})
		assert.deepEqual(planEmptyResponseRetry(1), {
			reason: "empty_response", attempt: 3, maxAttempts: 3, delaySeconds: 4, failed: false,
		})
		assert.deepEqual(planEmptyResponseRetry(2), {
			reason: "empty_response", attempt: 3, maxAttempts: 3, delaySeconds: 0, failed: true,
		})
		assert.equal(planEmptyResponseRetry(3).failed, true)
	})
	it("hides transient empty-response errors but not exhausted or unrelated errors", () => {
		assert.equal(shouldShowRetryErrorDetails(planEmptyResponseRetry(0)), false)
		assert.equal(shouldShowRetryErrorDetails(planEmptyResponseRetry(1)), false)
		assert.equal(shouldShowRetryErrorDetails(planEmptyResponseRetry(2)), true)
		assert.equal(shouldShowRetryErrorDetails({ reason: "auth", failed: false }), true)
		assert.equal(shouldShowRetryErrorDetails({}), true)
	})
})
