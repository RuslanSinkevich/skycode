import { randomBytes, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import {
	localUiUrl,
	managedEngineDiagnostics,
	managedEngineStatus,
	startManagedEngine,
	stopManagedEngine,
	type ManagedStatus,
} from "./EngineManager"

/** Injectable operations so the panel can be tested without a real Engine. */
export interface ManagerUiOps {
	status(workspace: string): Promise<ManagedStatus>
	start(workspace: string, enginePath?: string): Promise<ManagedStatus>
	stop(workspace: string): Promise<ManagedStatus>
	diagnostics(workspace: string): Promise<unknown>
	uiUrl(workspace: string): Promise<string>
}

export interface ManagerUiOptions {
	ops?: ManagerUiOps
	/** Passed to startManagedEngine; defaults to the bundled engine.js. */
	enginePath?: string
}

export interface ManagerUiHandle {
	url: string
	port: number
	token: string
	close(): Promise<void>
}

const TOKEN_PATTERN = /^[a-f0-9]{64}$/
const MAX_BODY = 8 * 1024

/**
 * Exact messages produced by EngineManager. Anything else becomes a fixed category,
 * so arbitrary provider text or secrets can never reach the browser.
 */
const STARTUP_ERROR_CATEGORIES = ["storage-lock", "credential-storage", "storage-access", "startup-failed"] as const
const KNOWN_MANAGER_MESSAGES = new Set<string>([
	"Invalid local workspace grant",
	"Managed workspace grant mismatch",
	"Stop the managed Engine before revoking its grant",
	"No managed Engine is running",
	"Local browser receipt unavailable",
	"Engine control endpoint unavailable",
	"Engine control identity mismatch",
	"Invalid Engine busy status",
	"Local owner must authorize this workspace before managed launch",
	"VS Code Engine is paired; use it or stop its access locally before standalone launch",
	"Local owner must authorize this workspace before managed diagnostics",
	"A manually launched Engine is already running; stop it locally first",
	"Only an idle managed Engine can be stopped remotely",
	"Engine instance changed",
	"Engine instance changed during stop",
	"Managed Engine shutdown did not finish; no forced termination was attempted",
	"Managed Engine did not become ready; no process was forcibly stopped.",
	...STARTUP_ERROR_CATEGORIES.map(category => `Managed Engine did not become ready (${category}); no process was forcibly stopped.`),
])
const CONTROL_REJECTED_PATTERN = /^Engine control request rejected \([0-9]{1,3}\)$/

const FAILURE_CATEGORY: Record<string, string> = {
	"/api/status": "Status unavailable",
	"/api/diagnostics": "Diagnostics unavailable",
	"/api/start": "Start failed",
	"/api/stop": "Stop failed",
	"/api/open": "Open failed",
}

const defaultOps: ManagerUiOps = {
	status: workspace => managedEngineStatus(workspace),
	start: (workspace, enginePath) => (enginePath ? startManagedEngine(workspace, enginePath) : startManagedEngine(workspace)),
	stop: workspace => stopManagedEngine(workspace),
	diagnostics: workspace => managedEngineDiagnostics(workspace),
	uiUrl: workspace => localUiUrl(workspace),
}

/** Never leak stack traces or arbitrary provider output; keep only recognized manager reasons. */
function safeMessage(error: unknown, fallback: string): string {
	const first = (error instanceof Error ? error.message : "").split("\n")[0].trim()
	return KNOWN_MANAGER_MESSAGES.has(first) || CONTROL_REJECTED_PATTERN.test(first) ? first : fallback
}

function statusPayload(workspace: string, status: ManagedStatus) {
	return status.running
		? { running: true, granted: status.granted, managed: status.managed, busy: status.busy, busyReasons: status.busyReasons ?? null, host: status.host, instanceId: status.instanceId, workspace }
		: { running: false, granted: status.granted, managed: false, busy: false, receiptPresent: status.receiptPresent, host: null, instanceId: null, workspace }
}

// String.raw keeps \n inside the inline script as an escape sequence instead of a real newline.
const PAGE = (nonce: string) => String.raw`<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Skycode Manager</title>
<style nonce="${nonce}">
:root{color-scheme:dark}body{margin:0;padding:24px;background:#1e1f24;color:#e6e6e6;font:14px/1.5 system-ui,sans-serif}
.card{max-width:720px;margin:0 auto;background:#26272e;border:1px solid #3a3b44;border-radius:10px;padding:20px}
h1{font-size:18px;margin:0 0 16px}.row{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px}
button{background:#2f6feb;color:#fff;border:0;border-radius:6px;padding:8px 14px;cursor:pointer;font:inherit}
button:disabled{opacity:.45;cursor:default}button.secondary{background:#3a3b44}
dl{display:grid;grid-template-columns:140px 1fr;gap:6px 12px;margin:0 0 16px}dt{color:#9a9aa6}dd{margin:0;word-break:break-all}
#message{white-space:pre-wrap;padding:10px 12px;border-radius:6px;background:#2b2c33;margin-bottom:12px}
#message.error{background:#4a1f24}#message.ok{background:#1f3a2a}
#diagnostics-output{margin:0;padding:10px 12px;background:#1b1c21;border-radius:6px;max-height:280px;overflow:auto}
.entry{padding:2px 0;border-bottom:1px solid #2b2c33;font-family:ui-monospace,monospace;font-size:12px}
a{color:#7aa2ff}
</style></head><body><div class="card">
<h1>Skycode Manager</h1>
<div id="message">Загрузка…</div>
<div class="row">
<button id="start">Запуск</button><button id="stop">Остановка</button>
<button id="open">Открыть чат</button><button id="refresh" class="secondary">Обновить</button>
<button id="diagnostics" class="secondary">Диагностика</button>
</div>
<dl><dt>Статус</dt><dd id="status">—</dd><dt>Workspace</dt><dd id="workspace">—</dd>
<dt>Host</dt><dd id="host">—</dd><dt>InstanceId</dt><dd id="instance">—</dd></dl>
<div id="diagnostics-output" hidden></div>
</div>
<script nonce="${nonce}">
"use strict"
var token = null;
(function () {
	var key = "skycode.manager.sessionToken"
	var hash = window.location.hash || ""
	var match = /(?:^|[#&])token=([a-f0-9]{64})(?:[&]|$)/.exec(hash)
	if (match) token = match[1]
	try {
		if (hash) {
			window.sessionStorage.removeItem(key)
			if (token) window.sessionStorage.setItem(key, token)
		} else {
			var saved = window.sessionStorage.getItem(key)
			if (/^[a-f0-9]{64}$/.test(saved || "")) token = saved
		}
	} catch (_) { /* Storage may be disabled; current fragment can still be used. */ }
	if (hash && window.history && window.history.replaceState) window.history.replaceState(null, "", window.location.pathname + window.location.search)
})()
var lastStatus = null;
var busyAction = null;
var keptError = null;
function el(id) { return document.getElementById(id) }
function say(text, kind) {
	var box = el("message")
	box.textContent = text
	box.className = kind || ""
}
function updateButtons() {
	var busy = busyAction !== null
	var status = lastStatus || {}
	el("start").disabled = busy || status.granted !== true || status.running === true || status.receiptPresent === true
	el("stop").disabled = busy || status.running !== true || status.managed !== true || status.busy === true
	el("open").disabled = busy || status.running !== true || status.managed !== true
	el("refresh").disabled = busy
	el("diagnostics").disabled = busy
}
function call(path, method) {
	if (!token) return Promise.reject(new Error("Токен не найден. Откройте адрес, выведенный в терминале."))
	var headers = { Authorization: "Bearer " + token }
	var init = method && method !== "GET" ? { method: method, headers: headers, cache: "no-store", body: "" } : { headers: headers, cache: "no-store" }
	return fetch(path, init).then(function (response) {
		return response.json().catch(function () { return null }).then(function (body) {
			if (!response.ok || !body) throw new Error((body && body.error) || "Ошибка запроса (" + response.status + ")")
			return body
		})
	})
}
// Коды занятости — из фиксированного allowlist; выводим через textContent, не HTML.
function statusLabel(status) {
	if (!status.busy) return "запущен"
	var codes = Array.isArray(status.busyReasons) ? status.busyReasons.filter(function (code) { return typeof code === "string" && code !== "" }) : []
	return codes.length ? "запущен (занят: " + codes.join(", ") + ")" : "запущен (занят)"
}
function render() {
	var status = lastStatus || {}
	el("status").textContent = status.running ? statusLabel(status) : status.receiptPresent === true || !lastStatus ? "состояние недоступно" : "остановлен"
	el("workspace").textContent = status.workspace || "—"
	el("host").textContent = status.host || "—"
	el("instance").textContent = status.instanceId || "—"
	updateButtons()
	if (status.running !== true && status.granted !== true) {
		say("Workspace не авторизован для управления. Выполните в терминале:\nnode dist/engine.js <workspace> --authorize-managed", "error")
		return false
	}
	return true
}
function loadStatus() {
	return call("/api/status").then(function (body) {
		lastStatus = body
		render()
		return body
	})
}
function refresh() {
	if (busyAction) return Promise.resolve()
	busyAction = "refresh"
	updateButtons()
	return loadStatus().then(function (body) {
		// A failed start/stop keeps its message instead of being overwritten by "Готово."
		if (keptError !== null) say(keptError, "error")
		else if (body.receiptPresent === true && !body.running) say("Ядро не отвечает. Обновите состояние; не запускайте второй экземпляр вслепую.", "error")
		else if (body.running === true || body.granted === true) say("Готово.")
		keptError = null
	}).catch(function (error) {
		keptError = null
		lastStatus = null
		render()
		say(error.message, "error")
	}).then(function () {
		busyAction = null
		updateButtons()
	})
}
function showChatLink(url) {
	var box = el("message")
	box.className = "ok"
	box.textContent = ""
	box.appendChild(document.createTextNode("Чат доступен: "))
	var link = document.createElement("a")
	link.textContent = "Открыть в новой вкладке"
	link.href = url
	link.target = "_blank"
	link.rel = "noopener noreferrer"
	box.appendChild(link)
}
function perform(kind) {
	if (busyAction) return Promise.resolve()
	busyAction = kind
	updateButtons()
	say("Выполняется…")
	var path = kind === "start" ? "/api/start" : kind === "stop" ? "/api/stop" : "/api/open"
	return call(path, "POST").then(function (body) {
		if (kind === "open") showChatLink(body.url)
		else lastStatus = body
	}).catch(function (error) {
		if (kind === "start" || kind === "stop") keptError = error.message
		else say(error.message, "error")
	}).then(function () {
		busyAction = null
		if (kind === "start" || kind === "stop") return refresh()
		updateButtons()
	})
}
function showDiagnostics() {
	if (busyAction) return Promise.resolve()
	busyAction = "diagnostics"
	updateButtons()
	say("Выполняется…")
	return call("/api/diagnostics").then(function (body) {
		var box = el("diagnostics-output")
		box.textContent = ""
		box.hidden = false
		var entries = (body && body.entries) || []
		if (!entries.length) {
			var empty = document.createElement("div")
			empty.className = "entry"
			empty.textContent = "Записей нет."
			box.appendChild(empty)
			say("Готово.")
			return
		}
		entries.forEach(function (entry) {
			var line = document.createElement("div")
			line.className = "entry"
			line.textContent = entry && entry.category ? String(entry.category) : "—"
			box.appendChild(line)
		})
		say("Готово.")
	}).catch(function (error) {
		say(error.message, "error")
	}).then(function () {
		busyAction = null
		updateButtons()
	})
}
el("refresh").addEventListener("click", function () { void refresh() })
el("start").addEventListener("click", function () { void perform("start") })
el("stop").addEventListener("click", function () { void perform("stop") })
el("open").addEventListener("click", function () { void perform("open") })
el("diagnostics").addEventListener("click", function () { void showDiagnostics() })
updateButtons()
void refresh()
</script></body></html>`

/**
 * Local, loopback-only management panel for one fixed workspace.
 * Independent of Bridge and of the Engine it manages. Never accepts paths or commands from requests.
 */
export async function startManagerUi(workspace: string, options: ManagerUiOptions = {}): Promise<ManagerUiHandle> {
	if (typeof workspace !== "string" || workspace.trim() === "") throw new Error("A fixed workspace path is required")
	const ops = options.ops ?? defaultOps
	const enginePath = options.enginePath
	const token = randomBytes(32).toString("hex")
	const server: Server = createServer()
	let authority = ""
	let origin = ""
	let inFlight = false

	function securityHeaders(nonce?: string): Record<string, string> {
		return {
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
			"X-Frame-Options": "DENY",
			"Cross-Origin-Resource-Policy": "same-origin",
			"Cross-Origin-Opener-Policy": "same-origin",
			// No CORS headers at all: cross-origin requests are refused, never granted.
			"Content-Security-Policy": nonce
				? `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
				: "default-src 'none'; script-src 'none'; style-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
		}
	}

	function respond(response: ServerResponse, code: number, body: string, contentType = "application/json; charset=utf-8") {
		response.writeHead(code, { "Content-Type": contentType, ...securityHeaders() })
		response.end(body)
	}

	function authorized(candidate: string | undefined): boolean {
		if (typeof candidate !== "string" || !TOKEN_PATTERN.test(candidate)) return false
		return timingSafeEqual(Buffer.from(candidate, "ascii"), Buffer.from(token, "ascii"))
	}

	async function drain(request: IncomingMessage): Promise<boolean> {
		let size = 0
		for await (const chunk of request) {
			size += (chunk as Buffer).length
			if (size > MAX_BODY) return false
		}
		return true
	}

	async function handle(request: IncomingMessage, response: ServerResponse) {
		// Exact Host blocks DNS rebinding; a present Origin must be our own on every route.
		if (request.headers.host !== authority) return respond(response, 403, JSON.stringify({ error: "Forbidden" }))
		const requestOrigin = request.headers.origin
		if (requestOrigin !== undefined && requestOrigin !== origin) return respond(response, 403, JSON.stringify({ error: "Forbidden" }))
		const route = new URL(request.url ?? "/", origin).pathname
		if (request.method === "OPTIONS") return respond(response, 405, JSON.stringify({ error: "Method not allowed" }))

		if (route === "/" && request.method === "GET") {
			const nonce = randomBytes(16).toString("base64")
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...securityHeaders(nonce) })
			return response.end(PAGE(nonce))
		}
		if (!route.startsWith("/api/")) return respond(response, 404, JSON.stringify({ error: "Not found" }))

		// State-changing requests must carry our own Origin; foreign ones were already rejected above.
		if (request.method !== "GET" && requestOrigin === undefined) return respond(response, 403, JSON.stringify({ error: "Forbidden" }))

		const bearer = request.headers.authorization?.startsWith("Bearer ") ? request.headers.authorization.slice(7) : undefined
		if (!authorized(bearer)) return respond(response, 401, JSON.stringify({ error: "Unauthorized" }))
		if (!(await drain(request))) return respond(response, 413, JSON.stringify({ error: "Request body too large" }))

		const isGet = request.method === "GET"
		const failure = FAILURE_CATEGORY[route] ?? "Request failed"
		const isPost = request.method === "POST"
		if (isPost) {
			// One manager operation at a time; never bypasses the guards above.
			if (inFlight) return respond(response, 409, JSON.stringify({ error: "Another operation is already running" }))
			inFlight = true
		}
		try {
			if (route === "/api/status" && isGet) return respond(response, 200, JSON.stringify(statusPayload(workspace, await ops.status(workspace))))
			if (route === "/api/diagnostics" && isGet) return respond(response, 200, JSON.stringify(await ops.diagnostics(workspace)))
			if (route === "/api/start" && isPost) return respond(response, 200, JSON.stringify(statusPayload(workspace, await ops.start(workspace, enginePath))))
			if (route === "/api/stop" && isPost) return respond(response, 200, JSON.stringify(statusPayload(workspace, await ops.stop(workspace))))
			// Verified local UI receipt; returned only to the authorized local owner and never logged.
			if (route === "/api/open" && isPost) return respond(response, 200, JSON.stringify({ url: await ops.uiUrl(workspace) }))
			return respond(response, 405, JSON.stringify({ error: "Method not allowed" }))
		} catch (error) {
			return respond(response, 500, JSON.stringify({ error: safeMessage(error, failure) }))
		} finally {
			if (isPost) inFlight = false
		}
	}

	server.on("request", (request, response) => {
		void handle(request, response).catch(() => {
			if (!response.headersSent) respond(response, 500, JSON.stringify({ error: "Request failed" }))
			else response.end()
		})
	})

	await new Promise<void>((resolve, reject) => {
		const fail = (error: Error) => reject(error)
		server.once("error", fail)
		server.listen(0, "127.0.0.1", () => {
			server.removeListener("error", fail)
			resolve()
		})
	})
	const port = (server.address() as AddressInfo).port
	authority = `127.0.0.1:${port}`
	origin = `http://${authority}`

	let closing: Promise<void> | undefined
	return {
		url: `${origin}/#token=${token}`,
		port,
		token,
		close: () => {
			if (!closing) {
				closing = new Promise<void>(resolve => server.close(() => resolve()))
				server.closeAllConnections?.()
			}
			return closing
		},
	}
}
