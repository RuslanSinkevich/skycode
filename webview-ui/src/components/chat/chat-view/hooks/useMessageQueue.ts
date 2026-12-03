import type { SkycodeMessage } from "@shared/ExtensionMessage"
import { EmptyRequest } from "@shared/proto/skycode/common"
import { AskResponseRequest, NewTaskRequest } from "@shared/proto/skycode/task"
import { useCallback, useEffect, useRef, useState } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { TaskServiceClient } from "@/services/grpc-client"

export interface QueuedMessage {
	id: string
	text: string
	images: string[]
	files: string[]
}

export interface MessageQueueState {
	queue: QueuedMessage[]
	selectedIndex: number
	sendingId?: string
}

export interface MessageQueueActions {
	addToQueue: (text: string, images: string[], files: string[]) => void
	sendNow: () => void // [→] - прервать AI и отправить первый
	removeSelected: () => void // [🗑] - удалить выбранный
	clearQueue: () => void // [✕] - очистить всю очередь
	selectItem: (index: number) => void
}

// [SKYCODE] Очередь по вкладкам: tabId -> сообщения
type QueuesByTab = Record<string, QueuedMessage[]>

// [SKYCODE] Автоотправка только для «простаивающих» ask. На approval-ask (command, tool, ...)
// messageResponse означает «отклонить с комментарием», поэтому очередь там не трогаем.
const IDLE_ASKS = new Set(["completion_result", "resume_completed_task", "followup", "plan_mode_respond", "resume_task"])

/** Дебаунс «Enter на пустом поле» — два Enter подряд отправляют только одно сообщение */
const SEND_NOW_DEBOUNCE_MS = 400

const FALLBACK_TAB_ID = "default"

// [SKYCODE] Зеркалит useMessageHandlers: resume_task -> yesButtonClicked, остальное -> messageResponse
function getResponseType(skycodeAsk: string | undefined): string {
	return skycodeAsk === "resume_task" ? "yesButtonClicked" : "messageResponse"
}

/** Survive webview remount (focus change, panel hide/show, host crash) — sessionStorage is per-tab. */
const QUEUE_STORAGE_KEY = "skycode.messageQueue.v2"

function isQueuedMessage(m: unknown): m is QueuedMessage {
	const x = m as QueuedMessage | null
	return !!x && typeof x.id === "string" && typeof x.text === "string" && Array.isArray(x.images) && Array.isArray(x.files)
}

function loadPersistedQueues(): QueuesByTab {
	if (typeof window === "undefined" || !window.sessionStorage) {
		return {}
	}
	try {
		const raw = window.sessionStorage.getItem(QUEUE_STORAGE_KEY)
		if (!raw) {
			return {}
		}
		const parsed = JSON.parse(raw)
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return {}
		}
		const result: QueuesByTab = {}
		for (const [tabId, list] of Object.entries(parsed)) {
			if (Array.isArray(list)) {
				const items = list.filter(isQueuedMessage)
				if (items.length > 0) {
					result[tabId] = items
				}
			}
		}
		return result
	} catch {
		return {}
	}
}

function persistQueues(queues: QueuesByTab): void {
	if (typeof window === "undefined" || !window.sessionStorage) {
		return
	}
	try {
		if (Object.keys(queues).length === 0) {
			window.sessionStorage.removeItem(QUEUE_STORAGE_KEY)
		} else {
			window.sessionStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(queues))
		}
	} catch {
		// quota / disabled storage — non-critical
	}
}

const EMPTY_QUEUE: QueuedMessage[] = []

/**
 * Cursor-style message queue (по вкладкам).
 * Pure reactive - no timers, no polling.
 *
 * 1. AI working → messages go to queue of the active tab
 * 2. idle skycodeAsk appears + queue of this tab not empty → auto-send first
 * 3. [→] button → cancelTask → skycodeAsk appears → auto-send
 *
 * Survives webview remounts via sessionStorage so a mid-stream reload
 * (focus change, host restart) doesn't silently drop queued messages.
 */
export function useMessageQueue(_messages: SkycodeMessage[], skycodeAsk: string | undefined): MessageQueueState & MessageQueueActions {
	const { activeTabId, tabs } = useExtensionState()
	const tabId = activeTabId ?? FALLBACK_TAB_ID

	const [queues, setQueues] = useState<QueuesByTab>(() => loadPersistedQueues())
	const [selectedIndex, setSelectedIndex] = useState(0)
	const sendingRef = useRef(new Set<string>())
	const [inFlight, setInFlight] = useState<Record<string, string>>({})
	const lastSendNowRef = useRef(0)
	// [SKYCODE] Актуальные значения для колбэков без устаревших замыканий
	const queuesRef = useRef(queues)
	const tabIdRef = useRef(tabId)
	const askTs = _messages.at(-1)?.ts
	const partial = _messages.at(-1)?.partial === true

	tabIdRef.current = tabId


	const queue = queues[tabId] ?? EMPTY_QUEUE

	// Единая точка изменения: синхронно обновляет ref и state
	const updateQueue = useCallback((targetTabId: string, fn: (prev: QueuedMessage[]) => QueuedMessage[]) => {
		const prevAll = queuesRef.current
		const next = fn(prevAll[targetTabId] ?? EMPTY_QUEUE)
		const nextAll = { ...prevAll }
		if (next.length === 0) {
			delete nextAll[targetTabId]
		} else {
			nextAll[targetTabId] = next
		}
		queuesRef.current = nextAll
		setQueues(nextAll)
	}, [])

	// Persist whenever the queues change
	useEffect(() => {
		persistQueues(queues)
	}, [queues])

	// [SKYCODE] Чистим очереди закрытых вкладок
	useEffect(() => {
		if (!tabs || tabs.length === 0) {
			return
		}
		const alive = new Set(tabs.map((t) => t.id))
		const current = queuesRef.current
		const stale = Object.keys(current).filter((id) => id !== FALLBACK_TAB_ID && !alive.has(id))
		if (stale.length === 0) {
			return
		}
		const nextAll = { ...current }
		for (const id of stale) {
			delete nextAll[id]
		}
		queuesRef.current = nextAll
		setQueues(nextAll)
	}, [tabs])

	// При смене вкладки выбранный индекс сбрасываем
	// biome-ignore lint/correctness/useExhaustiveDependencies: сброс именно по смене tabId
	useEffect(() => {
		setSelectedIndex(0)
	}, [tabId])

	// Add message to queue
	const addToQueue = useCallback(
		(text: string, images: string[], files: string[]) => {
			updateQueue(tabId, (prev) => [
				...prev,
				{
					id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
					text,
					images,
					files,
				},
			])
		},
		[tabId, updateQueue],
	)

	const lastAttempt = useRef(new Map<string, string>())
	const deliver = useCallback(async (target: string, message: QueuedMessage, ask: string, ts: number) => {
		if (sendingRef.current.has(target)) return
		sendingRef.current.add(target)
		lastAttempt.current.set(target, String(ts))
		setInFlight((prev) => ({ ...prev, [target]: message.id }))
		try {
			await TaskServiceClient.askResponse(AskResponseRequest.create({
				messageId: message.id, sessionId: target, approvalId: String(ts), responseType: getResponseType(ask),
				text: message.text, images: message.images, files: message.files,
			}))
			updateQueue(target, (prev) => prev.filter((item) => item.id !== message.id))
			setSelectedIndex(0)
		} catch (error) {
			console.error("[MessageQueue] Delivery failed; keeping queued message", error)
		} finally {
			sendingRef.current.delete(target)
			setInFlight((prev) => { const next = { ...prev }; delete next[target]; return next })
		}
	}, [updateQueue])

	const sendNow = useCallback(async () => {
		const target = tabId
		const first = queuesRef.current[target]?.[0]
		if (!first || sendingRef.current.has(target) || Date.now() - lastSendNowRef.current < SEND_NOW_DEBOUNCE_MS) return
		lastSendNowRef.current = Date.now()
		if (_messages.length === 0) {
			sendingRef.current.add(target)
			try {
				await TaskServiceClient.newTask(NewTaskRequest.create({sessionId: target, text: first.text, images: first.images, files: first.files}))
				updateQueue(target, (prev) => prev.filter((m) => m.id !== first.id))
			} catch (err) {
				console.error("[MessageQueue] Could not resume queued input", err)
			} finally {
				sendingRef.current.delete(target)
			}
		} else if (skycodeAsk && !partial && askTs !== undefined) {
			await deliver(target, first, skycodeAsk, askTs)
		} else {
			try {
				await TaskServiceClient.cancelTask(EmptyRequest.create({ sessionId: target }))
			} catch (error) {
				console.error("[MessageQueue] Interrupt failed", error)
			}
		}
	}, [tabId, skycodeAsk, partial, askTs, deliver, _messages.length, updateQueue])

	// Remove selected message
	const removeSelected = useCallback(() => {
		if (queue.length === 0) {
			return
		}
		updateQueue(tabIdRef.current, (prev) => prev.filter((_, i) => i !== selectedIndex))
		setSelectedIndex((prev) => Math.max(0, Math.min(prev, queue.length - 2)))
	}, [queue.length, selectedIndex, updateQueue])

	// Clear entire queue
	const clearQueue = useCallback(() => {
		updateQueue(tabIdRef.current, () => EMPTY_QUEUE)
		setSelectedIndex(0)
	}, [updateQueue])

	// Select item
	const selectItem = useCallback(
		(index: number) => {
			setSelectedIndex(Math.max(0, Math.min(index, queue.length - 1)))
		},
		[queue.length],
	)

	// CORE: React to skycodeAsk changes - auto-send when an idle ask appears and the current tab's queue has messages.
	// IMPORTANT: We must wait for the ask message to be fully complete (partial === false/undefined).
	// During streaming, ask messages arrive as partial=true first (e.g. followup question being typed),
	// and we must NOT consume the queue until the AI has fully finished writing its response.
	useEffect(() => {
		if (queue[0] && skycodeAsk && IDLE_ASKS.has(skycodeAsk) && !partial && askTs !== undefined &&
			lastAttempt.current.get(tabId) !== String(askTs)) {
			void deliver(tabId, queue[0], skycodeAsk, askTs)
		}
	}, [queue, tabId, skycodeAsk, partial, askTs, deliver])

	return {
		queue,
		sendingId: inFlight[tabId],
		selectedIndex,
		addToQueue,
		sendNow,
		removeSelected,
		clearQueue,
		selectItem,
	}
}
