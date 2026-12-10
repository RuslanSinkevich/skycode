import { combineApiRequests } from "@shared/combineApiRequests"
import { combineCommandSequences } from "@shared/combineCommandSequences"
import { combineErrorRetryMessages } from "@shared/combineErrorRetryMessages"
import { combineHookSequences } from "@shared/combineHookSequences"
import type { SkycodeMessage } from "@shared/ExtensionMessage"
import { filterVisibleMessages, groupByTurns, groupLowStakesTools, groupMessages } from "./messageUtils"

function prepare(messages: SkycodeMessage[], hooks: boolean, task: SkycodeMessage | undefined, showContextTrim: boolean) {
	const body = messages.slice(1)
	const modifiedMessages = combineErrorRetryMessages(combineApiRequests(combineCommandSequences(hooks ? combineHookSequences(body) : body)))
	const visibleMessages = filterVisibleMessages(modifiedMessages).filter(message => showContextTrim || message.say !== "context_trim")
	const turns = groupByTurns(groupLowStakesTools(groupMessages(visibleMessages)), task)
	return { modifiedMessages, visibleMessages, turns }
}

function replaceLast<T>(list: T[], item: T): T[] {
	const copy = list.slice()
	copy[copy.length - 1] = item
	return copy
}

// Partial text and reasoning patches preserve the completed prefix. Reuse its
// grouping only when the previous tail survived every transform by identity.
export function createChatHistorySelector() {
	let previous: SkycodeMessage[] = []
	let lastHooks = false
	let lastShowContextTrim = false
	let lastTask: SkycodeMessage | undefined
	let result: ReturnType<typeof prepare> | undefined
	return (messages: SkycodeMessage[], hooks: boolean, task?: SkycodeMessage, showContextTrim = false) => {
		if (result && previous === messages && lastHooks === hooks && lastShowContextTrim === showContextTrim && lastTask === task) return result
		const old = previous.at(-1)
		const tail = messages.at(-1)
		const turn = result?.turns.at(-1)
		const item = turn?.items.at(-1)
		if (result && turn && old && tail && lastHooks === hooks && lastShowContextTrim === showContextTrim && task === lastTask &&
			previous.length === messages.length && old.partial && tail.partial && old.ts === tail.ts &&
			old.type === "say" && tail.type === old.type && old.say === tail.say &&
			(tail.say === "text" || tail.say === "reasoning") && !!old.text && !!tail.text &&
			result.modifiedMessages.at(-1) === old && result.visibleMessages.at(-1) === old &&
			(item === old || (Array.isArray(item) && item.at(-1) === old)) &&
			previous.every((msg, i) => i === messages.length - 1 || msg === messages[i])) {
			const updated = Array.isArray(item) ? Object.assign(item.slice(0, -1).concat(tail), "_isProcessBlock" in item ? { _isProcessBlock: item._isProcessBlock } : {}) : tail
			result = {
				modifiedMessages: replaceLast(result.modifiedMessages, tail),
				visibleMessages: replaceLast(result.visibleMessages, tail),
				turns: replaceLast(result.turns, { ...turn, items: replaceLast(turn.items, updated) }),
			}
		} else {
			result = prepare(messages, hooks, task, showContextTrim)
		}
		previous = messages
		lastTask = task
		lastHooks = hooks
		lastShowContextTrim = showContextTrim
		return result
	}
}
