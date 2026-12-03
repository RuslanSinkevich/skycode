import { act, renderHook } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { useChatState } from "./useChatState"
import { useMessageQueue } from "./useMessageQueue"

const host = vi.hoisted(() => ({ tab: "A", askResponse: vi.fn(), cancelTask: vi.fn() }))
vi.mock("@/context/ExtensionStateContext", () => ({
	useExtensionState: () => ({ activeTabId: host.tab, tabs: [{id: "A"}, {id: "B"}] })
}))
vi.mock("@/services/grpc-client", () => ({ TaskServiceClient: host }))

it("puts a late transcription and attachments back in their originating draft", () => {
	const hook = renderHook(({tab}) => useChatState([], tab), {initialProps: {tab: "A"}})
	const finishDictation = hook.result.current.setInputValue
	act(() => hook.result.current.setSelectedFiles(["a.ts"]))
	hook.rerender({tab: "B"})
	act(() => { hook.result.current.setInputValue("B"); finishDictation("spoken in A") })
	expect(hook.result.current.inputValue).toBe("B")
	expect(hook.result.current.selectedFiles).toEqual([])
	hook.rerender({tab: "A"})
	expect(hook.result.current.inputValue).toBe("spoken in A")
	expect(hook.result.current.selectedFiles).toEqual(["a.ts"])
})

it("keeps queued input until acknowledgement from its original tab", async () => {
	sessionStorage.clear()
	host.tab = "A"
	let ack!: () => void
	host.askResponse.mockImplementation(() => new Promise<void>((r) => {ack = r}))
	const hook = renderHook(({ask}: {ask?: "followup"}) => useMessageQueue(
		ask ? [{ts: 5, type: "ask", ask}] : [], ask), {initialProps: {} as {ask?: "followup"}})
	act(() => hook.result.current.addToQueue("from A", [], ["a.ts"]))
	hook.rerender({ask: "followup"})
	expect(host.askResponse.mock.calls[0][0]).toMatchObject({sessionId:"A",approvalId:"5",text:"from A"})
	expect(hook.result.current.queue).toHaveLength(1)
	host.tab = "B"
	hook.rerender({})
	act(() => hook.result.current.addToQueue("from B", [], []))
	await act(async () => ack())
	expect(hook.result.current.queue.map(m => m.text)).toEqual(["from B"])
	host.tab = "A"
	hook.rerender({})
	expect(hook.result.current.queue).toEqual([])
})
