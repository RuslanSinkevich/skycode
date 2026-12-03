import type { SkycodeMessage } from "@shared/ExtensionMessage"
import { expect, it } from "vitest"
import { createChatHistorySelector } from "./chatHistorySelector"

it("updates a streaming tail without regrouping completed turns and invalidates on tab switch", () => {
	const msg = (ts: number, say: SkycodeMessage["say"], text: string): SkycodeMessage => ({ ts, type: "say", say, text })
	const messages = [msg(1, "task", "A"), msg(2, "text", "first"), msg(3, "user_feedback", "more"),
		{ ...msg(4, "text", "hello"), partial: true }]
	const select = createChatHistorySelector()
	const before = select(messages, false, messages[0])
	const patched = [...messages.slice(0, -1), { ...messages[3], text: "hello there" }]
	const after = select(patched, false, messages[0])
	expect(after).toEqual(createChatHistorySelector()(patched, false, messages[0]))
	expect(after.turns[0]).toBe(before.turns[0])
	const other = [msg(1, "task", "B"), msg(4, "text", "different task")]
	expect(select(other, false, other[0])).toEqual(createChatHistorySelector()(other, false, other[0]))
})
