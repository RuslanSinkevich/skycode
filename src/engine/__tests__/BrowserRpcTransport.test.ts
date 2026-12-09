import assert from "node:assert/strict"
import { describe, it } from "mocha"

describe("Browser Engine transport recovery", () => {
	it("restores observations without replaying tasks, and retains tab-local access on reload", async () => {
		// Node runs the Webview package as ESM; resolve its actual TS entry at runtime.
		const modulePath = "../../../webview-ui/src/config/BrowserRpcTransport.ts"
		const { BrowserRpcTransport } = await import(modulePath) as typeof import("../../../webview-ui/src/config/BrowserRpcTransport")
		const sockets: FakeSocket[] = []
		const timers = new Map<number, { callback: () => void; delay: number }>()
		let nextTimer = 0
		const storage = new Map<string, string>()
		const token = "a".repeat(64)
		const location = { hash: "#token=" + token, pathname: "/", search: "", host: "127.0.0.1:12345" }
		const browser = Object.assign(new EventTarget(), {
			location,
			history: { replaceState: () => { location.hash = "" } },
			sessionStorage: {
				getItem: (key: string) => storage.get(key) ?? null,
				setItem: (key: string, value: string) => { storage.set(key, value) },
				removeItem: (key: string) => { storage.delete(key) },
			},
			setTimeout: (callback: () => void, delay: number) => { timers.set(++nextTimer, { callback, delay }); return nextTimer },
			clearTimeout: (id: number) => { timers.delete(id) },
		})
		class FakeSocket extends EventTarget {
			static readonly OPEN = 1
			readyState = 0
			readonly sent: string[] = []
			readonly url: string
			readonly protocols: string[]
			constructor(url: string, protocols: string[]) {
				super()
				this.url = url
				this.protocols = protocols
				sockets.push(this)
			}
			open() { this.readyState = 1; this.dispatchEvent(new Event("open")) }
			send(data: string) { this.sent.push(data) }
			close() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event("close")) }
		}
		const fakeDocument = {
			createElement: () => ({ className: "", textContent: "", setAttribute() {}, append() {}, remove() {} }),
			body: { append() {} },
		}
		const saved = new Map<string, PropertyDescriptor | undefined>()
		for (const [key, value] of Object.entries({ window: browser, document: fakeDocument, WebSocket: FakeSocket })) {
			saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
			Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
		}
		try {
			const transport = new BrowserRpcTransport()
			assert.equal(location.hash, "")
			assert.equal(sockets[0].protocols[1], "token." + token)
			sockets[0].open()
			const responses: unknown[] = []
			browser.addEventListener("message", event => responses.push((event as MessageEvent).data))
			transport.postMessage({ type: "grpc_request", grpc_request: { service: "skycode.StateService", method: "subscribeToState", request_id: "state", message: {}, is_streaming: true } })
			transport.postMessage({ type: "grpc_request", grpc_request: { service: "skycode.SessionService", method: "createSession", request_id: "task", message: {}, is_streaming: false } })
			assert.equal(sockets[0].sent.length, 2)
			sockets[0].close()
			assert.deepEqual(responses, [{ type: "grpc_response", grpc_response: { request_id: "task", error: "Connection lost; request outcome unknown. Check current state before retrying.", is_streaming: false } }])
			const retry = [...timers.entries()].find(([, timer]) => timer.delay === 500)
			assert.ok(retry)
			timers.delete(retry[0])
			retry[1].callback()
			assert.equal(sockets.length, 2)
			sockets[1].open()
			assert.deepEqual(sockets[1].sent.map(value => JSON.parse(value).grpc_request.request_id), ["state"])
			// A normal page refresh no longer needs a token fragment.
			new BrowserRpcTransport()
			assert.equal(sockets[2].protocols[1], "token." + token)
		} finally {
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor)
				else Reflect.deleteProperty(globalThis, key)
			}
		}
	})
})
