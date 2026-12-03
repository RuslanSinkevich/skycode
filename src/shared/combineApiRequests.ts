import { SkycodeMessage } from "./ExtensionMessage"

/**
 * Combines API request start and finish messages in an array of SkycodeMessages.
 *
 * This function looks for pairs of 'api_req_started' and 'api_req_finished' messages.
 * When it finds a pair, it combines them into a single 'api_req_combined' message.
 * The JSON data in the text fields of both messages are merged.
 *
 * @param messages - An array of SkycodeMessage objects to process.
 * @returns A new array of SkycodeMessage objects with API requests combined.
 *
 * @example
 * const messages = [
 *   { type: "say", say: "api_req_started", text: '{"request":"GET /api/data"}', ts: 1000 },
 *   { type: "say", say: "api_req_finished", text: '{"cost":0.005}', ts: 1001 }
 * ];
 * const result = combineApiRequests(messages);
 * // Result: [{ type: "say", say: "api_req_started", text: '{"request":"GET /api/data","cost":0.005}', ts: 1000 }]
 */
export function combineApiRequests(messages: SkycodeMessage[]): SkycodeMessage[] {
	const result: SkycodeMessage[] = []
	let pendingIndex: number | undefined
	for (const message of messages) {
		if (message.type === "say" && message.say === "api_req_finished") {
			if (pendingIndex !== undefined) {
				const start = result[pendingIndex]
				result[pendingIndex] = { ...start, text: JSON.stringify({
					...JSON.parse(start.text || "{}"), ...JSON.parse(message.text || "{}"),
				}) }
				pendingIndex = undefined
			}
			continue
		}
		if (pendingIndex === undefined && message.type === "say" && message.say === "api_req_started") {
			pendingIndex = result.length
		}
		result.push(message)
	}
	return result
}
