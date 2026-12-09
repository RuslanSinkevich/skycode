import type { WebviewMessage } from "@shared/WebviewMessage"

type Pending = { request: WebviewMessage; sent: boolean }

// Only existing observation streams may be restored. Never resend task starts,
// terminal approvals, edits, or other unary calls with an uncertain outcome.
const OBSERVATION_STREAMS = new Set([
	"skycode.StateService.subscribeToState",
	"skycode.SessionService.subscribeToSession",
	"skycode.McpService.subscribeToMcpServers",
	"skycode.ModelsService.subscribeToOpenRouterModels",
	"skycode.ModelsService.subscribeToLiteLlmModels",
	"skycode.UiService.subscribeToAddToInput",
	"skycode.UiService.subscribeToChatButtonClicked",
	"skycode.UiService.subscribeToAccountButtonClicked",
	"skycode.UiService.subscribeToSettingsButtonClicked",
	"skycode.UiService.subscribeToPartialMessage",
	"skycode.UiService.subscribeToRelinquishControl",
	"skycode.UiService.subscribeToShowWebview",
	"skycode.DictationService.subscribeToDictationText",
])

const TOKEN_KEY = "skycode.engine.sessionToken"
const RETRY_DELAYS = [500, 1000, 2000, 4000, 8000]

function isObservation(message: WebviewMessage): boolean {
	const rpc = message.grpc_request
	return !!rpc?.is_streaming && OBSERVATION_STREAMS.has(rpc.service + "." + rpc.method)
}

/** The browser credential is scoped to this tab and origin, including its port.
 * A new Engine instance still requires its own locally issued access URL. */
export class BrowserRpcTransport {
	private socket?: WebSocket
	private readonly token?: string
	private readonly pending = new Map<string, Pending>()
	private banner?: HTMLDivElement
	private attempt = 0
	private interrupted = false
	private failed = false

	constructor() {
		const supplied = new URLSearchParams(window.location.hash.slice(1)).get("token")
		let token = supplied
		try {
			if (supplied !== null) {
				// Never silently fall back to an older credential after an invalid URL.
				window.sessionStorage.removeItem(TOKEN_KEY)
				if (/^[a-f0-9]{64}$/.test(supplied)) window.sessionStorage.setItem(TOKEN_KEY, supplied)
			} else token = window.sessionStorage.getItem(TOKEN_KEY)
		} catch { /* Private browsing may disable session storage. The current tab can still connect. */ }
		if (supplied !== null) window.history.replaceState(null, "", window.location.pathname + window.location.search)
		if (!token || !/^[a-f0-9]{64}$/.test(token)) {
			this.failed = true
			this.showBanner("Open Skycode from the local Engine Manager or VS Code Connections to obtain a fresh access URL.")
			return
		}
		this.token = token
		this.connect()
	}

	private connect() {
		if (!this.token || this.failed) return
		const socket = new WebSocket("ws://" + window.location.host + "/rpc", ["skycode.v1", "token." + this.token])
		this.socket = socket
		const lost = (reason: string) => {
			if (this.socket !== socket) return
			window.clearTimeout(timeout)
			this.socket = undefined
			socket.close()
			this.recover(reason)
		}
		const timeout = window.setTimeout(() => lost("Skycode Engine connection timed out."), 10000)
		socket.addEventListener("open", () => {
			if (this.socket !== socket) return
			window.clearTimeout(timeout)
			this.attempt = 0
			this.interrupted = false
			this.banner?.remove()
			this.banner = undefined
			for (const item of this.pending.values()) this.send(item)
		})
		socket.addEventListener("message", (event) => {
			if (this.socket !== socket || typeof event.data !== "string") return
			try {
				const data = JSON.parse(event.data)
				const rpc = data?.grpc_response
				if (data?.type !== "grpc_response" || !this.pending.has(rpc?.request_id)) return
				if (!rpc.is_streaming) this.pending.delete(rpc.request_id)
				window.dispatchEvent(new MessageEvent("message", { data }))
			} catch {
				lost("Invalid response from Skycode Engine.")
			}
		})
		socket.addEventListener("close", () => lost("Skycode Engine disconnected."))
		socket.addEventListener("error", () => lost("Could not connect to Skycode Engine."))
	}

	postMessage(message: WebviewMessage) {
		if (message.type === "grpc_request_cancel") {
			const id = message.grpc_request_cancel?.request_id
			if (!id) return
			const item = this.pending.get(id)
			this.pending.delete(id)
			if (item?.sent && this.socket?.readyState === WebSocket.OPEN) {
				try { this.socket.send(JSON.stringify(message)) } catch { this.socket.close() }
			}
			return
		}
		if (message.type !== "grpc_request" || !message.grpc_request) return
		const id = message.grpc_request.request_id
		if (this.failed || (this.interrupted && !isObservation(message)) || this.pending.size >= 128) {
			queueMicrotask(() => this.failRequest(id, "Skycode Engine is unavailable; request was not sent"))
			return
		}
		const item = { request: message, sent: false }
		this.pending.set(id, item)
		if (this.socket?.readyState === WebSocket.OPEN) this.send(item)
	}

	private send(item: Pending) {
		if (!this.socket || this.failed || item.sent) return
		try {
			this.socket.send(JSON.stringify(item.request))
			item.sent = true
		} catch {
			this.socket.close()
		}
	}

	private failRequest(id: string, error: string) {
		window.dispatchEvent(new MessageEvent("message", {
			data: { type: "grpc_response", grpc_response: { request_id: id, error, is_streaming: false } },
		}))
	}

	private recover(reason: string) {
		this.interrupted = true
		for (const [id, item] of this.pending) {
			if (isObservation(item.request)) {
				item.sent = false
				continue
			}
			this.pending.delete(id)
			this.failRequest(id, item.sent ? "Connection lost; request outcome unknown. Check current state before retrying." : "Connection lost; request was not sent.")
		}
		if (this.attempt >= RETRY_DELAYS.length) {
			this.failed = true
			for (const id of this.pending.keys()) this.failRequest(id, reason)
			this.pending.clear()
			this.showBanner("Skycode Engine is unavailable. If it was restarted, open it again from Connections or Engine Manager.", true)
			return
		}
		const delay = RETRY_DELAYS[this.attempt++]
		this.showBanner("Skycode Engine disconnected. Reconnecting…")
		window.setTimeout(() => this.connect(), delay)
	}

	private showBanner(reason: string, retry = false) {
		this.banner?.remove()
		const banner = document.createElement("div")
		banner.className = "skycode-engine-disconnected"
		banner.setAttribute("role", "alert")
		banner.textContent = reason
		if (retry) {
			const button = document.createElement("button")
			button.type = "button"
			button.textContent = "Retry connection"
			button.onclick = () => window.location.reload()
			banner.append(" ", button)
		}
		document.body.append(banner)
		this.banner = banner
	}
}
