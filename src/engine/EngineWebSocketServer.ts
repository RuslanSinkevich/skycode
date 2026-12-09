import { randomBytes, timingSafeEqual } from "node:crypto"
import type { EventEmitter } from "node:events"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { readFile, realpath, stat } from "node:fs/promises"
import type { Duplex } from "node:stream"
import path from "node:path"
import type { Controller } from "@/core/controller"
import { Logger } from "@/shared/services/Logger"
import { EngineRpcConnection } from "./EngineRpcConnection"
import { captureEngineDiagnostics } from "./EngineDiagnostics"
import { dispatchAgentRequest } from "./AgentRpcConnection"
import { publishLocalUi } from "./EngineManager"
import { publishEnginePairing, type EngineHost } from "./EnginePairing"
import { ExternalAgentTasks, type ExternalAgentLauncher } from "@/services/external-access/ExternalAgentTasks"

// ws is bundled by esbuild. Keep this small structural interface at the transport boundary.
interface Socket extends EventEmitter {
	readyState: number
	bufferedAmount: number
	send(data: string): void
	close(code?: number, reason?: string): void
	terminate(): void
}
interface SocketServer extends EventEmitter {
	handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, callback: (ws: Socket) => void): void
	close(callback: (error?: Error) => void): void
}
const { WebSocketServer } = require("ws") as {
	WebSocketServer: new (options: {
		noServer: boolean
		maxPayload: number
		perMessageDeflate: boolean
		handleProtocols(protocols: Set<string>): string | false
	}) => SocketServer
}

const PROTOCOL = "skycode.v1"
const MAX_PAYLOAD = 16 * 1024 * 1024
const MIME: Record<string, string> = {
	".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
	".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
	".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
	".webp": "image/webp", ".wasm": "application/wasm", ".json": "application/json",
}

export interface EngineServerOptions {
	controller: Controller
	uiDirectory?: string
	port?: number
	token?: string
	agentLauncher?: ExternalAgentLauncher
	agentTrustedSession?: boolean
	agentDelegatedApprovals?: boolean
	managedShutdown?: () => void
	agentDiscovery?: { workspace: string; host: EngineHost }
}

export async function startEngineServer(options: EngineServerOptions) {
	const token = options.token ?? randomBytes(32).toString("hex")
	if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Engine token must contain 64 lowercase hex characters")
	if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)) {
		throw new Error("Invalid engine port")
	}
	const ui = options.uiDirectory ? await realpath(options.uiDirectory) : undefined
	const instanceId = randomBytes(16).toString("hex")
	const agentToken = options.agentLauncher ? randomBytes(32).toString("hex") : undefined
	// Trusted embedded host: initially two tasks. Interactive launch approval remains single-task.
	// The API-slot limiter is independent; all jobs still share the workspace and settings.
	const configuredLimit = process.env.SKYCODE_MAX_EXTERNAL_AGENTS
	const maxExternalAgents = options.agentTrustedSession && options.agentDiscovery?.host === "embedded"
		? configuredLimit === "1" ? 1 : 2
		: options.agentTrustedSession && options.agentDiscovery?.host === "standalone"
			? configuredLimit === "2" ? 2 : configuredLimit === "3" ? 3 : 1
			: 1
	const agents = options.agentLauncher ? new ExternalAgentTasks(options.agentLauncher, undefined, undefined, !options.agentTrustedSession, undefined, true, maxExternalAgents) : undefined
	let diagnostics: ReturnType<typeof captureEngineDiagnostics> | undefined
	const clients = new Map<Socket, { close(): void }>()
	const ownerClients = new Set<Socket>()
	// [SKYCODE] Фиксированные коды занятости: без ID, текста, путей и raw logs.
	const busyReasons = (): string[] => [
		...(agents?.busy ? ["external-agent"] : []),
		...(ownerClients.size > 0 ? ["owner-client"] : []),
		...options.controller.getBusyReasons(),
	]
	const busy = () => busyReasons().length > 0
	const wss = new WebSocketServer({
		noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false,
		handleProtocols: (protocols) => protocols.has(PROTOCOL) ? PROTOCOL : false,
	})
	let authority = ""
	let origin = ""
	let closed = false
	let shutdownRequested = false
	let closing: Promise<void> | undefined

	function authorized(candidate: string | undefined, expected = token): boolean {
		return typeof candidate === "string" && /^[a-f0-9]{64}$/.test(candidate) &&
			timingSafeEqual(Buffer.from(candidate, "ascii"), Buffer.from(expected, "ascii"))
	}
	function respond(response: ServerResponse, code: number, body: string, contentType = "text/plain; charset=utf-8") {
		response.writeHead(code, { "Content-Type": contentType, "Cache-Control": "no-store" })
		response.end(body)
	}
	async function http(request: IncomingMessage, response: ServerResponse) {
		response.setHeader("X-Content-Type-Options", "nosniff")
		response.setHeader("Referrer-Policy", "no-referrer")
		response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' ws://" + authority + " https://openrouter.ai https://*.openrouter.ai; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
		if (request.headers.host !== authority || (request.headers.origin && request.headers.origin !== origin)) return respond(response, 403, "Forbidden")
		if (request.url === "/control/status" || request.url === "/control/stop") {
			const bearer = request.headers.authorization?.startsWith("Bearer ") ? request.headers.authorization.slice(7) : undefined
			if (request.headers.origin || !agentToken || !authorized(bearer, agentToken) || !options.agentDiscovery || !agents) return respond(response, 403, "Forbidden")
			if (request.url === "/control/status" && request.method === "GET") {
				// busy и busyReasons — из одного snapshot, чтобы они не разъезжались.
				const reasons = busyReasons()
				return respond(response, 200, JSON.stringify({
					...options.agentDiscovery, instanceId, managed: !!options.managedShutdown, busy: reasons.length > 0, busyReasons: reasons, llmLoad: options.controller.apiSlotLimiter.snapshot(),
				}), "application/json")
			}
			if (request.url !== "/control/stop" || request.method !== "POST") return respond(response, 405, "Method not allowed")
			if (!options.managedShutdown || busy() || shutdownRequested) return respond(response, 409, "Engine is busy or not managed")
			shutdownRequested = true
			response.once("finish", options.managedShutdown)
			return respond(response, 202, "Stopping")
		}
		if (request.method !== "GET") return respond(response, 405, "Method not allowed")
		if (request.url === "/health") return respond(response, 200, JSON.stringify({ status: "ready", protocol: PROTOCOL }), "application/json")
		if (!ui) return respond(response, 404, "Browser UI is not configured")
		if (request.url === "/") {
			return respond(response, 200, '<!doctype html><html lang="en" class="vscode-dark dark" data-skycode-engine="true"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Skycode Engine</title><link rel="preload" href="/assets/codicon.ttf" as="font" type="font/ttf" crossorigin><link rel="stylesheet" href="/assets/index.css"></head><body class="vscode-dark dark" data-skycode-engine="true"><div id="root"></div><script type="module" src="/assets/index.js"></script></body></html>', "text/html; charset=utf-8")
		}
		const url = request.url ?? ""
		if (!/^\/assets\/[a-zA-Z0-9_./-]+$/.test(url) || url.split("/").some((part) => part === ".." || part === ".")) return respond(response, 404, "Not found")
		const type = MIME[path.extname(url)]
		if (!type) return respond(response, 404, "Not found")
		try {
			const filename = await realpath(path.join(ui, url.slice(1)))
			const relative = path.relative(ui, filename)
			if (!relative || relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)) return respond(response, 404, "Not found")
			const info = await stat(filename)
			if (!info.isFile() || info.size > 64 * 1024 * 1024) return respond(response, 404, "Not found")
			const contents = await readFile(filename)
			response.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" })
			response.end(contents)
		} catch {
			respond(response, 404, "Not found")
		}
	}
	const server = createServer((request, response) => {
		void http(request, response).catch(() => {
			if (!response.headersSent) respond(response, 500, "Engine server error")
			else response.destroy()
		})
	})
	server.on("upgrade", (request, socket, head) => {
		const protocols = String(request.headers["sec-websocket-protocol"] ?? "").split(",").map((item) => item.trim())
		const browserToken = protocols.find((item) => item.startsWith("token."))?.slice(6)
		const headerToken = request.headers.authorization?.startsWith("Bearer ") ? request.headers.authorization.slice(7) : undefined
		const originAllowed = request.headers.origin === undefined || request.headers.origin === origin
		const agentProtocolToken = protocols.find((item) => item.startsWith("agent."))?.slice(6)
		const isAgent = !!agentToken && !request.headers.origin && !browserToken && authorized(headerToken ?? agentProtocolToken, agentToken)
		const isOwner = authorized(browserToken ?? headerToken)
		if (closed || shutdownRequested || request.url !== "/rpc" || request.headers.host !== authority || !originAllowed ||
			!protocols.includes(PROTOCOL) || (!isOwner && !isAgent) || clients.size >= 8) {
			socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
			return
		}
		wss.handleUpgrade(request, socket, head, (ws) => {
			// Record only fixed, non-sensitive browser transport causes. A peer-supplied
			// close reason can contain arbitrary text and must never enter diagnostics.
			let closeRecorded = false
			const report = (category: string) => {
				if (isAgent || closeRecorded) return
				closeRecorded = true
				Logger.warn(category)
			}
			const closeSocket = (code: number, reason: string, category: string) => {
				report(category)
				ws.close(code, reason)
			}
			const send = (message: unknown) => {
				if (ws.readyState !== 1) return
				if (ws.bufferedAmount > MAX_PAYLOAD * 2) { closeSocket(1008, "Slow client", "Browser WebSocket: server rejected slow client"); return }
				ws.send(JSON.stringify(message))
			}
			const connection = isAgent && agents ? {
				async receive(input: unknown) { send(await dispatchAgentRequest(agents, input, options.agentDiscovery ? {
					workspace: options.agentDiscovery.workspace, host: options.agentDiscovery.host, instanceId, diagnostics: true, ...(options.agentTrustedSession ? { trustedSession: true } : {}), ...(options.agentDelegatedApprovals ? { delegatedApprovals: true } : {}),
				} : undefined, diagnostics?.get)) },
				close() {},
			} : new EngineRpcConnection(options.controller, send)
			clients.set(ws, connection)
			if (!isAgent) ownerClients.add(ws)
			const cleanup = () => { connection.close(); clients.delete(ws); ownerClients.delete(ws) }
			ws.on("close", (code: number) => {
				if (!closed && code !== 1000 && code !== 1001) {
					report(code === 1006 ? "Browser WebSocket: abnormal closure" :
						[1002, 1003, 1007, 1008, 1009, 1010].includes(code) ? "Browser WebSocket: peer protocol closure" :
						"Browser WebSocket: other closure")
				}
				cleanup()
			})
			ws.on("error", (error: NodeJS.ErrnoException) => {
				report(error.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH" ? "Browser WebSocket: inbound payload too large" : "Browser WebSocket: socket error")
				cleanup()
				ws.terminate()
			})
			ws.on("message", (raw: Buffer, binary: boolean) => {
				if (shutdownRequested) { closeSocket(1001, "Engine stopping", "Browser WebSocket: server shutting down"); return }
				if (binary) { closeSocket(1003, "Text frames only", "Browser WebSocket: server rejected binary frame"); return }
				try {
					void connection.receive(JSON.parse(raw.toString("utf8"))).catch(() => closeSocket(1011, "RPC failed", "Browser WebSocket: server RPC failed"))
				} catch { closeSocket(1007, "Invalid JSON", "Browser WebSocket: server rejected invalid JSON") }
			})
		})
	})
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(options.port ?? 0, "127.0.0.1", () => {
			server.off("error", reject)
			resolve()
		})
	})
	const address = server.address()
	if (!address || typeof address === "string") throw new Error("Engine listener did not bind")
	authority = "127.0.0.1:" + address.port
	origin = "http://" + authority
	let unpublish: (() => Promise<void>) | undefined
	let unpublishUi: (() => Promise<void>) | undefined
	const result = {
		port: address.port,
		url: origin,
		websocketUrl: "ws://" + authority + "/rpc",
		token,
		agentToken,
		isBusy: busy,
		async close() {
			if (closing) return closing
			closed = true
			agents?.dispose()
			diagnostics?.close()
			for (const [ws, connection] of clients) { connection.close(); ws.terminate() }
			clients.clear()
			ownerClients.clear()
			closing = Promise.all([
				unpublish?.(), unpublishUi?.(),
				new Promise<void>((resolve) => wss.close(() => resolve())),
				new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() }),
			]).then(() => undefined)
			return closing
		},
	}
	try {
		if (agentToken) diagnostics = captureEngineDiagnostics()
		if (agentToken && options.agentDiscovery) {
			if (options.managedShutdown) unpublishUi = await publishLocalUi(options.agentDiscovery.workspace, result.url + "/#token=" + token, instanceId)
			unpublish = await publishEnginePairing(options.agentDiscovery, result.websocketUrl, agentToken, instanceId)
		}
		return result
	} catch (error) {
		await result.close()
		throw error
	}
}
