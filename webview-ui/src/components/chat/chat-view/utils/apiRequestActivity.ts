import type { SkycodeApiReqInfo, SkycodeMessage } from "@shared/ExtensionMessage"

/** A previous incomplete request is not evidence that the current request is running. */
export function hasOpenApiRequest(messages: readonly SkycodeMessage[]): boolean {
	let latest: SkycodeMessage | undefined
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].say === "api_req_started") {
			latest = messages[i]
			break
		}
	}
	if (!latest?.text) return false
	try {
		const info: SkycodeApiReqInfo = JSON.parse(latest.text)
		return info != null && typeof info === "object" && !Array.isArray(info) &&
			info.cost == null && !info.cancelReason && !info.streamingFailedMessage
	} catch {
		return false
	}
}
