import { randomBytes, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { type ExternalAnalysisRunner, ExternalAnalysisTasks } from "./ExternalAnalysisTasks"
import { type ExternalAgentLauncher, ExternalAgentTasks } from "./ExternalAgentTasks"

export interface ExternalAccessOptions {
	workspace: () => ReadonlyArray<{ name: string; path: string }>
}

const MAX_BODY_BYTES = 64 * 1024

class RequestError extends Error {
	constructor(readonly status: number, message: string) {
		super(message)
	}
}

async function readPrompt(req: IncomingMessage): Promise<string> {
	if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
		throw new RequestError(415, "Expected application/json")
	}
	const length = req.headers["content-length"]
	if (length !== undefined && Number(length) > MAX_BODY_BYTES) throw new RequestError(413, "Request too large")
	const body = await new Promise<Buffer>((resolve, reject) => {
		const chunks: Buffer[] = []
		let size = 0
		let exceeded = false
		req.on("data", (chunk: Buffer) => {
			if (exceeded) return
			size += chunk.length
			if (size > MAX_BODY_BYTES) {
				exceeded = true
				chunks.length = 0
				reject(new RequestError(413, "Request too large"))
				return
			}
			chunks.push(chunk)
		})
		req.once("end", () => { if (!exceeded) resolve(Buffer.concat(chunks)) })
		req.once("aborted", () => reject(new RequestError(400, "Request aborted")))
		req.once("error", reject)
	})
	let parsed: unknown
	try {
		parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body))
	} catch {
		throw new RequestError(400, "Invalid JSON")
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).length !== 1 ||
		!("prompt" in parsed) || typeof parsed.prompt !== "string" || !parsed.prompt.trim()) {
		throw new RequestError(400, "Expected a non-empty prompt")
	}
	return parsed.prompt
}

function reply(res: ServerResponse, status: number, value: unknown): void {
	if (res.destroyed || res.writableEnded) return
	res.statusCode = status
	res.end(JSON.stringify(value))
}

export class ExternalAccessServer {
	private server: Server | undefined
	private tasks: ExternalAnalysisTasks | undefined
	private agentTasks: ExternalAgentTasks | undefined
	private token: string | undefined
	private readonly instanceId = randomBytes(16).toString("hex")

	constructor(private readonly options: ExternalAccessOptions) {}

	isRunning(token: string): boolean {
		return this.server?.listening === true && this.token === token
	}

	status(): { running: boolean; busy: boolean; port?: number } {
		const address = this.server?.address()
		return {
			running: this.server?.listening === true,
			busy: !!(this.tasks?.busy || this.agentTasks?.busy),
			port: address && typeof address !== "string" ? address.port : undefined,
		}
	}

	async start(createRunner?: () => ExternalAnalysisRunner, launchAgent?: ExternalAgentLauncher, requiresApproval = true, port = 0, delegatesApprovals = false): Promise<{ port: number; token: string }> {
		if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port")
		if (this.server || this.tasks?.busy || this.agentTasks?.busy) throw new Error("External access already enabled or draining")
		if (delegatesApprovals && (!launchAgent || requiresApproval)) throw new Error("Invalid delegated approval mode")
		if (createRunner && launchAgent) throw new Error("Choose one external access mode")
		const tasks = createRunner ? new ExternalAnalysisTasks(createRunner) : undefined
		const agentTasks = launchAgent ? new ExternalAgentTasks(launchAgent, undefined, undefined, requiresApproval) : undefined
		this.tasks = tasks
		this.agentTasks = agentTasks
		const token = randomBytes(32).toString("hex")
		const expected = Buffer.from("Bearer " + token)
		const server = createServer({ connectionsCheckingInterval: 1000 }, (req, res) => {
			res.setHeader("Content-Type", "application/json; charset=utf-8")
			res.setHeader("Cache-Control", "no-store")
			res.setHeader("Connection", "close")
			res.setHeader("X-Content-Type-Options", "nosniff")
			void this.handle(server, expected, tasks, agentTasks, requiresApproval, delegatesApprovals, req, res).catch((error: unknown) => {
				req.resume()
				if (error instanceof RequestError) reply(res, error.status, { error: error.message })
				else reply(res, 500, { error: "Request failed" })
			})
		})
		server.requestTimeout = 5000
		server.headersTimeout = 5000
		server.maxConnections = 16
		server.setTimeout(5000, (socket) => socket.destroy())
		this.server = server
		try {
			await new Promise<void>((resolve, reject) => {
				const fail = (error: unknown) => {
					server.removeListener("error", fail)
					server.removeListener("listening", ready)
					server.removeListener("close", stopped)
					reject(error)
				}
				const stopped = () => fail(new Error("External access stopped"))
				const ready = () => {
					server.removeListener("error", fail)
					server.removeListener("close", stopped)
					server.on("error", () => { if (this.server === server) this.dispose() })
					resolve()
				}
				server.once("error", fail)
				server.once("close", stopped)
				server.once("listening", ready)
				try {
					server.listen(port, "127.0.0.1")
				} catch (error) {
					fail(error)
				}
			})
			const address = server.address()
			if (this.server !== server || !address || typeof address === "string") throw new Error("External access stopped")
			this.token = token
			return { port: address.port, token }
		} catch (error) {
			if (this.server === server) this.dispose()
			throw error
		}
	}

	private async handle(
		server: Server, expected: Buffer, tasks: ExternalAnalysisTasks | undefined, agentTasks: ExternalAgentTasks | undefined, requiresApproval: boolean, delegatesApprovals: boolean, req: IncomingMessage, res: ServerResponse,
	): Promise<void> {
		const address = server.address()
		if (this.server !== server || !address || typeof address === "string" ||
			req.headers.host !== "127.0.0.1:" + address.port || req.headers.origin !== undefined) {
			throw new RequestError(403, "Forbidden")
		}
		const supplied = Buffer.from(req.headers.authorization ?? "")
		if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
			throw new RequestError(401, "Unauthorized")
		}
		if (req.method === "GET" && req.url === "/health") {
			reply(res, 200, { protocol: 1, instanceId: this.instanceId,
				capabilities: agentTasks ? ["health", "workspace", "agentTasks", "agentSessions", "agentEvents", "agentApprovals"] : tasks ? ["health", "workspace", "analysisTasks"] : ["health", "workspace"],
				agentExecution: !!agentTasks, analysisOnly: !!tasks, agentRequiresLocalApproval: !!agentTasks && requiresApproval, agentTrustedSession: !!agentTasks && !requiresApproval, agentDelegatedApprovals: !!agentTasks && delegatesApprovals, agentSandbox: false })
			return
		}
		if (req.method === "GET" && req.url === "/workspace") {
			reply(res, 200, { instanceId: this.instanceId, folders: this.options.workspace() })
			return
		}
		if (req.url === "/agent/sessions" && req.method === "GET") {
			if (!agentTasks) throw new RequestError(403, "Agent disabled")
			reply(res, 200, { sessions: agentTasks.listSessions() })
			return
		}
		const continuation = /^\/agent\/sessions\/(external_[0-9a-f-]{36})\/tasks$/.exec(req.url ?? "")
		if ((req.url === "/agent/tasks" || continuation) && req.method === "POST") {
			if (!agentTasks) throw new RequestError(403, "Agent disabled")
			if (agentTasks.busy) throw new RequestError(409, "Agent busy")
			const prompt = await readPrompt(req)
			if (this.server !== server || req.aborted || res.destroyed) throw new RequestError(403, "External access stopped")
			if (agentTasks.busy) throw new RequestError(409, "Agent busy")
			// Keep the exact prompt reviewable in the local confirmation dialog; reject hidden control characters.
			if (Buffer.byteLength(prompt, "utf8") > 4096) throw new RequestError(413, "Agent prompt exceeds 4096 UTF-8 bytes")
			if (Array.from(prompt).some((char) => {
				const code = char.codePointAt(0)!
				return (code < 32 && code !== 9 && code !== 10 && code !== 13) || (code >= 127 && code <= 159) ||
					/\p{Cf}/u.test(char)
			})) throw new RequestError(400, "Agent prompt contains hidden control characters")
			if (continuation && !agentTasks.listSessions().some((session) => session.sessionId === continuation[1] && session.continuable)) {
				throw new RequestError(409, "Session is not continuable")
			}
			reply(res, 202, agentTasks.submit(prompt, continuation?.[1]))
			return
		}
		const decisionMatch = /^\/agent\/tasks\/([0-9a-f-]{36})\/approvals\/([0-9a-f]{64})\/(approve|reject)$/.exec(req.url ?? "")
		if (decisionMatch) {
			if (req.method !== "POST") throw new RequestError(405, "Method not allowed")
			if (!agentTasks || !delegatesApprovals) throw new RequestError(403, "Delegated approval disabled")
			if (!agentTasks.decideApproval(decisionMatch[1], decisionMatch[2], decisionMatch[3] === "approve" ? "approve" : "reject")) {
				throw new RequestError(409, "Approval is no longer pending or not delegated")
			}
			req.resume()
			reply(res, 200, agentTasks.get(decisionMatch[1]))
			return
		}
		const eventMatch = /^\/agent\/tasks\/([0-9a-f-]{36})\/events$/.exec(req.url ?? "")
		if (eventMatch && req.method === "GET") {
			if (!agentTasks) throw new RequestError(403, "Agent disabled")
			const events = agentTasks.getEvents(eventMatch[1])
			if (!events) throw new RequestError(404, "Task not found")
			reply(res, 200, { events })
			return
		}
		const agentMatch = /^\/agent\/tasks\/([0-9a-f-]{36})(\/cancel)?$/.exec(req.url ?? "")
		if (agentMatch) {
			if (!agentTasks) throw new RequestError(403, "Agent disabled")
			const cancel = !!agentMatch[2]
			if (req.method !== (cancel ? "POST" : "GET")) throw new RequestError(405, "Method not allowed")
			const job = cancel ? agentTasks.cancel(agentMatch[1]) : agentTasks.get(agentMatch[1])
			if (!job) throw new RequestError(404, "Task not found")
			req.resume()
			reply(res, 200, job)
			return
		}
		if (req.url === "/tasks" && req.method === "POST") {
			if (!tasks) throw new RequestError(403, "Analysis disabled")
			if (tasks.busy) throw new RequestError(409, "Analysis busy")
			const prompt = await readPrompt(req)
			if (this.server !== server || req.aborted || res.destroyed) throw new RequestError(403, "External access stopped")
			if (tasks.busy) throw new RequestError(409, "Analysis busy")
			reply(res, 202, tasks.submit(prompt))
			return
		}
		const match = /^\/tasks\/([0-9a-f-]{36})(\/cancel)?$/.exec(req.url ?? "")
		if (match) {
			if (!tasks) throw new RequestError(403, "Analysis disabled")
			const job = !match[2] && req.method === "GET" ? tasks.get(match[1])
				: match[2] && req.method === "POST" ? tasks.cancel(match[1]) : undefined
			if ((!match[2] && req.method !== "GET") || (match[2] && req.method !== "POST")) {
				throw new RequestError(405, "Method not allowed")
			}
			if (!job) throw new RequestError(404, "Task not found")
			req.resume()
			reply(res, 200, job)
			return
		}
		throw new RequestError(404, "Not found")
	}

	dispose(): void {
		const server = this.server
		this.server = undefined
		this.token = undefined
		this.tasks?.dispose()
		this.agentTasks?.dispose()
		if (server) {
			server.close()
			server.closeAllConnections()
		}
	}
}
