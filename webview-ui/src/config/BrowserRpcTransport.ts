import type { WebviewMessage } from "@shared/WebviewMessage"

type Pending = { request: WebviewMessage; sent: boolean }

/** Browser transport for existing ProtoBus React clients. Never replay mutating calls. */
export class BrowserRpcTransport {
	private socket?: WebSocket
	private failed = false
	private readonly pending = new Map<string, Pending>()

	constructor() {
		const token = new URLSearchParams(window.location.hash.slice(1)).get("token")
		if (token) window.history.replaceState(null, "", window.location.pathname)
		if (!token || !/^[a-f0-9]{64}$/.test(token)) {
			this.disconnect("Open the local Skycode Engine URL printed by the CLI (including its access token).")
			return
		}
		const socket = new WebSocket("ws://" + window.location.host + "/rpc", ["skycode.v1", "token." + token])
		this.socket = socket
		const timeout = window.setTimeout(() => {
			this.disconnect("Skycode Engine connection timed out.")
			socket.close()
		}, 10000)
		socket.addEventListener("open", () => {
			window.clearTimeout(timeout)
			for (const item of this.pending.values()) this.send(item)
		})
		socket.addEventListener("message", (event) => {
			if (typeof event.data !== "string") return
			try {
				const data = JSON.parse(event.data)
				const rpc = data?.grpc_response
				if (data?.type !== "grpc_response" || !this.pending.has(rpc?.request_id)) return
				if (!rpc.is_streaming) this.pending.delete(rpc.request_id)
				window.dispatchEvent(new MessageEvent("message", { data }))
			} catch {
				this.disconnect("Invalid response from Skycode Engine.")
				socket.close()
			}
		})
		socket.addEventListener("close", () => {
			window.clearTimeout(timeout)
			this.disconnect("Skycode Engine disconnected. Reopen its local access URL to reconnect. Running tasks are not replayed.")
		})
		socket.addEventListener("error", () => {
			window.clearTimeout(timeout)
			this.disconnect("Could not connect to Skycode Engine.")
			socket.close()
		})
	}

	postMessage(message: WebviewMessage) {
		if (message.type === "grpc_request_cancel") {
			const id = message.grpc_request_cancel?.request_id
			if (!id) return
			const item = this.pending.get(id)
			this.pending.delete(id)
			if (item?.sent && this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message))
			return
		}
		if (message.type !== "grpc_request" || !message.grpc_request) return
		const id = message.grpc_request.request_id
		if (this.failed || this.pending.size >= 128) {
			queueMicrotask(() => this.failRequest(id, "Skycode Engine is unavailable or busy"))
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
			this.disconnect("Could not send request to Skycode Engine.")
			this.socket.close()
		}
	}

	private failRequest(id: string, error: string) {
		window.dispatchEvent(new MessageEvent("message", {
			data: { type: "grpc_response", grpc_response: { request_id: id, error, is_streaming: false } },
		}))
	}

	private disconnect(reason: string) {
		if (this.failed) return
		this.failed = true
		for (const id of this.pending.keys()) this.failRequest(id, reason)
		this.pending.clear()
		const banner = document.createElement("div")
		banner.className = "skycode-engine-disconnected"
		banner.setAttribute("role", "alert")
		banner.textContent = reason
		document.body.append(banner)
	}
}
