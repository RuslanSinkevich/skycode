/** Retry only the current request which ended without usable assistant output.
 * Three attempts total: initial request and at most two automatic retries.
 */
export const EMPTY_RESPONSE_MESSAGE_PREFIX = "No usable assistant response"

export function planEmptyResponseRetry(retriesAlreadyMade: number) {
	const maxAttempts = 3
	const failed = retriesAlreadyMade >= maxAttempts - 1
	return {
		reason: "empty_response" as const,
		attempt: Math.min(retriesAlreadyMade + 2, maxAttempts),
		maxAttempts,
		delaySeconds: failed ? 0 : 2 ** (retriesAlreadyMade + 1),
		failed,
	}
}

/** Other errors retain their existing presentation; only this transient failure is quiet. */
export function shouldShowRetryErrorDetails(retry: { reason?: unknown; failed?: unknown }): boolean {
	return retry.reason !== "empty_response" || retry.failed === true
}
