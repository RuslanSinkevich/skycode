import assert from "node:assert/strict"
import { request as httpRequest } from "node:http"
import { runInNewContext } from "node:vm"
import { after, before, describe, it } from "mocha"
import type { ManagedStatus } from "../EngineManager"
import { startManagerUi, type ManagerUiHandle, type ManagerUiOps } from "../EngineManagerUi"

const WORKSPACE = "D:\\fixed\\workspace"
const OTHER = "/etc/passwd"
const WRONG_TOKEN = "f".repeat(64)

type Call = { name: string; workspace: string; enginePath?: string }

const STOPPED: ManagedStatus = { running: false, granted: true, receiptPresent: false }
const RUNNING: ManagedStatus = { running: true, granted: true, managed: true, busy: false, instanceId: "inst-1", host: "standalone" }

function fakeOps(calls: Call[], state: { status: ManagedStatus }): ManagerUiOps {
	return {
		async status(workspace) { calls.push({ name: "status", workspace }); return state.status },
		async start(workspace, enginePath) { calls.push({ name: "start", workspace, enginePath }); state.status = RUNNING; return state.status },
		async stop(workspace) { calls.push({ name: "stop", workspace }); state.status = STOPPED; return state.status },
		async diagnostics(workspace) { calls.push({ name: "diagnostics", workspace }); return { entries: [{ category: "Engine started" }], logScope: "engine-wide", rawDetails: false } },
		async uiUrl(workspace) { calls.push({ name: "uiUrl", workspace }); return "http://127.0.0.1:55555/#token=" + "a".repeat(64) },
	}
}

interface Probe {
	method?: string
	path?: string
	token?: string | null
	origin?: string | null
	host?: string
}

function probe(port: number, { method = "GET", path = "/api/status", token, origin, host }: Probe): Promise<{ status: number; text: string; headers: NodeJS.Dict<string | string[]> }> {
	return new Promise((resolve, reject) => {
		const headers: Record<string, string> = {}
		if (token) headers.authorization = "Bearer " + token
		if (origin) headers.origin = origin
		const req = httpRequest({
			host: "127.0.0.1", port, method, path,
			headers: host ? { ...headers, host } : headers,
		}, response => {
			let text = ""
			response.setEncoding("utf8")
			response.on("data", chunk => { text += chunk })
			response.on("end", () => resolve({ status: response.statusCode ?? 0, text, headers: response.headers }))
		})
		req.on("error", reject)
		req.end(method === "GET" ? undefined : "")
	})
}

function inlineScript(html: string): string {
	const match = /<script nonce="[^"]*">([\s\S]*?)<\/script>/.exec(html)
	assert.ok(match, "inline script is present")
	return match[1]
}

interface FakeElement {
	textContent: string
	className: string
	disabled: boolean
	hidden: boolean
	children: unknown[]
	appendChild: (child: unknown) => void
	addEventListener: (type: string, handler: () => void) => void
	click: () => void
	[key: string]: unknown
}

function makeElement(): FakeElement {
	const listeners: Record<string, () => void> = {}
	return {
		textContent: "", className: "", disabled: false, hidden: false, children: [],
		appendChild(child) { this.children.push(child) },
		addEventListener(type, handler) { listeners[type] = handler },
		click() { listeners.click?.() },
	}
}

interface RunResult {
	elements: Map<string, FakeElement>
	fetchCalls: { path: string; init: { headers?: Record<string, string> } }[]
	replaceStateArgs: unknown[]
	settle: () => Promise<void>
}

// Runs the real inline script in a node:vm sandbox with a minimal fake DOM/window/fetch. No browser, no network.
function runInlineScript(html: string, token: string | undefined, fetchImpl: (path: string, init: unknown) => Promise<unknown>, storage = new Map<string, string>()): RunResult {
	const elements = new Map<string, FakeElement>()
	const fetchCalls: RunResult["fetchCalls"] = []
	const replaceStateArgs: unknown[] = []
	const document = {
		getElementById(id: string) {
			let element = elements.get(id)
			if (!element) { element = makeElement(); elements.set(id, element) }
			return element
		},
		createElement: () => makeElement(),
		createTextNode: (text: string) => ({ text }),
	}
	const window = {
		location: { hash: token === undefined ? "" : `#token=${token}`, pathname: "/", search: "" },
		sessionStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
		history: { replaceState: (...args: unknown[]) => { replaceStateArgs.push(args) } },
	}
	const fetch = (path: string, init: { headers?: Record<string, string> }) => {
		fetchCalls.push({ path, init })
		return fetchImpl(path, init)
	}
	const context = { window, document, fetch, console }
	runInNewContext(inlineScript(html), context, { timeout: 2000 })
	return { elements, fetchCalls, replaceStateArgs, settle: () => new Promise<void>(resolve => setImmediate(resolve)) }
}

const jsonResponse = (body: unknown, ok = true, status = 200) => Promise.resolve({ ok, status, json: () => Promise.resolve(body) })

describe("Skycode Manager UI (local panel, real HTTP, fake ops)", () => {
	let handle: ManagerUiHandle
	let port = 0
	let token = ""
	const calls: Call[] = []

	before(async () => {
		handle = await startManagerUi(WORKSPACE, { ops: fakeOps(calls, { status: STOPPED }) })
		port = handle.port
		token = handle.token
	})

	after(async () => { await handle.close() })

	it("serves the static panel with a CSP nonce and never embeds the token", async () => {
		const response = await probe(port, { path: "/" })
		assert.equal(response.status, 200)
		assert.match(response.headers["content-security-policy"] as string, /script-src 'nonce-[A-Za-z0-9+/=]+'/)
		assert.match(response.headers["content-security-policy"] as string, /style-src 'nonce-[A-Za-z0-9+/=]+'/)
		assert.match(response.headers["content-security-policy"] as string, /frame-ancestors 'none'/)
		assert.match(response.headers["content-security-policy"] as string, /connect-src 'self'/)
		assert.match(response.headers["cache-control"] as string, /no-store/)
		assert.equal(response.headers["access-control-allow-origin"], undefined)
		assert.doesNotMatch(response.text, new RegExp(token))
	})

	it("serves an inline script with unique ids and \\n kept as an escape sequence", async () => {
		const html = (await probe(port, { path: "/" })).text
		assert.match(html, /<button id="diagnostics"/)
		assert.match(html, /<div id="diagnostics-output"/)
		assert.equal((html.match(/id="diagnostics"/g) ?? []).length, 1, "the button id is not duplicated by the container")
		assert.ok(inlineScript(html).includes("\\nnode dist/engine.js"), "the CLI hint keeps \\n as an escape sequence")
	})

	it("runs the inline script: removes the hash, sends Authorization on the first status call, throws nothing", async () => {
		const html = (await probe(port, { path: "/" })).text
		const result = runInlineScript(html, token, path => jsonResponse({ running: false, granted: true, workspace: WORKSPACE }))
		await result.settle()
		// The token fragment is stripped from history.
		assert.equal(result.replaceStateArgs.length, 1)
		assert.equal((result.replaceStateArgs[0] as unknown[])[2], "/")
		// The first request is a status fetch carrying the Bearer token.
		assert.equal(result.fetchCalls[0].path, "/api/status")
		assert.equal(result.fetchCalls[0].init.headers?.Authorization, "Bearer " + token)
		// No exception surfaced: the panel rendered a ready state.
		assert.equal(result.elements.get("message")?.className, "")
		assert.equal(result.elements.get("status")?.textContent, "остановлен")
	})

	it("retains only the current tab manager credential after reload and clears it for an invalid explicit URL", async () => {
		const html = (await probe(port, { path: "/" })).text
		const storage = new Map<string, string>()
		const response = () => jsonResponse({ ...STOPPED, workspace: WORKSPACE })
		await runInlineScript(html, token, response, storage).settle()
		const reloaded = runInlineScript(html, undefined, response, storage)
		await reloaded.settle()
		assert.equal(reloaded.fetchCalls[0].init.headers?.Authorization, "Bearer " + token)
		assert.equal(reloaded.replaceStateArgs.length, 0)
		const invalid = runInlineScript(html, "invalid", response, storage)
		await invalid.settle()
		assert.equal(invalid.fetchCalls.length, 0)
		assert.equal(storage.size, 0)
	})

	it("distinguishes an unavailable Engine from stopped and disables stale actions", async () => {
		const unavailable = await startManagerUi(WORKSPACE, { ops: fakeOps([], { status: { ...STOPPED, receiptPresent: true } }) })
		try {
			const payload = JSON.parse((await probe(unavailable.port, { token: unavailable.token })).text)
			assert.equal(payload.receiptPresent, true)
			const html = (await probe(unavailable.port, { path: "/" })).text
			const result = runInlineScript(html, unavailable.token, () => jsonResponse(payload))
			await result.settle()
			assert.equal(result.elements.get("status")?.textContent, "состояние недоступно")
			assert.equal(result.elements.get("start")?.disabled, true)
			assert.equal(result.elements.get("stop")?.disabled, true)
			assert.equal(result.elements.get("open")?.disabled, true)
			assert.equal(result.elements.get("message")?.className, "error")
			let failed = false
			const refresh = runInlineScript(html, unavailable.token, () => failed ? jsonResponse({ error: "Status unavailable" }, false, 500) : jsonResponse(RUNNING))
			await refresh.settle()
			assert.equal(refresh.elements.get("open")?.disabled, false)
			failed = true
			refresh.elements.get("refresh")?.click()
			await refresh.settle()
			assert.equal(refresh.elements.get("status")?.textContent, "состояние недоступно")
			assert.equal(refresh.elements.get("open")?.disabled, true)
		} finally { await unavailable.close() }
	})

	it("renders busy reasons from the status payload and disables stop while busy", async () => {
		const html = (await probe(port, { path: "/" })).text
		const result = runInlineScript(html, token, () =>
			jsonResponse({ ...RUNNING, busy: true, busyReasons: ["tab-awaiting", "cancelling"], workspace: WORKSPACE }))
		await result.settle()
		assert.equal(result.elements.get("status")?.textContent, "запущен (занят: tab-awaiting, cancelling)")
		assert.equal(result.elements.get("stop")?.disabled, true)
	})

	it("keeps the old \"запущен (занят)\" text for an Engine without busy reasons", async () => {
		const html = (await probe(port, { path: "/" })).text
		const result = runInlineScript(html, token, () =>
			jsonResponse({ ...RUNNING, busy: true, busyReasons: null, workspace: WORKSPACE }))
		await result.settle()
		assert.equal(result.elements.get("status")?.textContent, "запущен (занят)")
		assert.equal(result.elements.get("stop")?.disabled, true)
	})

	it("keeps the start/stop error after the follow-up refresh instead of showing Готово", async () => {
		const html = (await probe(port, { path: "/" })).text
		const result = runInlineScript(html, token, path =>
			path === "/api/start" ? jsonResponse({ error: "Start failed" }, false, 500) : jsonResponse({ running: false, granted: true, workspace: WORKSPACE }))
		await result.settle()
		assert.equal(result.elements.get("message")?.textContent, "Готово.")
		result.elements.get("start")?.click()
		await result.settle()
		assert.equal(result.elements.get("message")?.textContent, "Start failed")
		assert.equal(result.elements.get("message")?.className, "error")
	})

	it("rejects API access without a token and does not leak the token", async () => {
		for (const path of ["/api/status", "/api/diagnostics"]) {
			const response = await probe(port, { path, token: null })
			assert.equal(response.status, 401)
			assert.equal(response.headers["access-control-allow-origin"], undefined)
			assert.doesNotMatch(response.text, new RegExp(token))
		}
	})

	it("rejects a wrong token", async () => {
		const response = await probe(port, { token: WRONG_TOKEN })
		assert.equal(response.status, 401)
		assert.doesNotMatch(response.text, new RegExp(token))
	})

	it("rejects a wrong Host header (DNS rebinding)", async () => {
		assert.equal((await probe(port, { token, host: "attacker.example" })).status, 403)
		assert.equal((await probe(port, { token, host: "attacker.example", path: "/" })).status, 403)
	})

	it("rejects a foreign Origin on GET and POST, and a missing Origin on POST", async () => {
		const foreign = "http://evil.example"
		assert.equal((await probe(port, { token, origin: foreign })).status, 403)
		assert.equal((await probe(port, { path: "/", token, origin: foreign })).status, 403)
		assert.equal((await probe(port, { method: "POST", path: "/api/start", token, origin: foreign })).status, 403)
		assert.equal((await probe(port, { method: "POST", path: "/api/start", token })).status, 403)
	})

	it("reports status for the fixed workspace, ignoring any workspace from the request", async () => {
		calls.length = 0
		const response = await probe(port, { token, path: "/api/status?workspace=" + encodeURIComponent(OTHER) })
		assert.equal(response.status, 200)
		const body = JSON.parse(response.text)
		assert.equal(body.workspace, WORKSPACE)
		assert.equal(body.running, false)
		assert.deepEqual(calls, [{ name: "status", workspace: WORKSPACE }])
	})

	it("starts, stops, opens and reads diagnostics for the fixed workspace only", async () => {
		calls.length = 0
		const own = `http://127.0.0.1:${port}`

		const started = await probe(port, { method: "POST", path: "/api/start", token, origin: own })
		assert.equal(started.status, 200)
		assert.equal(JSON.parse(started.text).running, true)

		const opened = await probe(port, { method: "POST", path: "/api/open", token, origin: own })
		assert.equal(opened.status, 200)
		assert.match(JSON.parse(opened.text).url, /^http:\/\/127\.0\.0\.1:/)

		const stopped = await probe(port, { method: "POST", path: "/api/stop", token, origin: own })
		assert.equal(stopped.status, 200)
		assert.equal(JSON.parse(stopped.text).running, false)

		const diagnostics = await probe(port, { token, path: "/api/diagnostics" })
		assert.equal(diagnostics.status, 200)
		assert.equal(JSON.parse(diagnostics.text).entries[0].category, "Engine started")

		assert.deepEqual(calls.map(call => call.name), ["start", "uiUrl", "stop", "diagnostics"])
		assert.deepEqual(calls.map(call => call.workspace), [WORKSPACE, WORKSPACE, WORKSPACE, WORKSPACE])
	})

	it("answers 409 to a parallel POST while another operation is in flight", async () => {
		let release = () => {}
		const gate = new Promise<void>(resolve => { release = resolve })
		let markEntered = () => {}
		const entered = new Promise<void>(resolve => { markEntered = resolve })
		const busy = await startManagerUi(WORKSPACE, {
			ops: { ...fakeOps([], { status: STOPPED }), start: async () => { markEntered(); await gate; return RUNNING } },
		})
		try {
			const own = `http://127.0.0.1:${busy.port}`
			const request = () => probe(busy.port, { method: "POST", path: "/api/start", token: busy.token, origin: own })
			const first = request()
			await entered
			const second = await request()
			assert.equal(second.status, 409)
			release()
			const firstResponse = await first
			assert.equal(firstResponse.status, 200)
		} finally {
			release()
			await busy.close()
		}
	})

	it("maps unknown failures to a fixed category and keeps known manager reasons verbatim", async () => {
		const failing = await startManagerUi(WORKSPACE, {
			ops: {
				...fakeOps([], { status: STOPPED }),
				start: async () => { throw new Error("Managed Engine did not become ready (storage-lock); no process was forcibly stopped.\n    at secret/internal.js:1:1") },
				stop: async () => { throw new Error("provider token: super-secret-value\n    at secret/internal.js:1:1") },
			},
		})
		try {
			const own = `http://127.0.0.1:${failing.port}`
			const started = await probe(failing.port, { method: "POST", path: "/api/start", token: failing.token, origin: own })
			assert.equal(started.status, 500)
			assert.equal(JSON.parse(started.text).error, "Managed Engine did not become ready (storage-lock); no process was forcibly stopped.")

			const stopped = await probe(failing.port, { method: "POST", path: "/api/stop", token: failing.token, origin: own })
			assert.equal(stopped.status, 500)
			assert.equal(JSON.parse(stopped.text).error, "Stop failed")
			assert.doesNotMatch(stopped.text, /super-secret-value|secret\/internal/)
		} finally { await failing.close() }
	})

	it("shows the CLI authorization hint instead of authorizing over the API", async () => {
		const ungranted = await startManagerUi(WORKSPACE, { ops: fakeOps([], { status: { running: false, granted: false, receiptPresent: false } }) })
		try {
			const response = await probe(ungranted.port, { token: ungranted.token })
			assert.equal(JSON.parse(response.text).granted, false)
			const page = await probe(ungranted.port, { path: "/" })
			assert.match(page.text, /--authorize-managed/)
		} finally { await ungranted.close() }
	})

	it("closes the server", async () => {
		const closing = await startManagerUi(WORKSPACE, { ops: fakeOps([], { status: STOPPED }) })
		const target = closing.port
		await closing.close()
		await assert.rejects(() => probe(target, { token: closing.token }), (error: NodeJS.ErrnoException) => error.code === "ECONNREFUSED")
	})
})
