import { randomUUID } from "node:crypto"
import { parseArgs } from "node:util"
import { managedEngineStatus, startManagedEngine, stopManagedEngine, managedEngineDiagnostics } from "./EngineManager"
import { discoverEnginePairing, workspaceIdentity } from "./EnginePairing"
import type { EventEmitter } from "node:events"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"

interface ClientSocket extends EventEmitter {
	send(message: string): void
	terminate(): void
}
const WebSocket = require("ws") as new (url: string, protocols: string[], options: {
	headers: Record<string, string>; maxPayload: number; handshakeTimeout: number
}) => ClientSocket

const prompt = z.string().trim().min(1).max(4096)
const jobId = z.string().uuid()
const sessionId = z.string().regex(/^external_[a-f0-9-]{36}$/)
const mutatingActions = new Set(["start", "continue", "cancel", "close_session", "close_completed_sessions", "decide_approval"])

async function main() {
	const { values } = parseArgs({ options: { workspace: { type: "string" } }, allowPositionals: false })
	const workspace = values.workspace ? await workspaceIdentity(values.workspace) : undefined
	const url = process.env.SKYCODE_ENGINE_URL ?? ""
	const token = process.env.SKYCODE_AGENT_TOKEN ?? ""
	if (!workspace && (!/^ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/rpc$/.test(url) || !/^[a-f0-9]{64}$/.test(token))) {
		throw new Error("Use --workspace PATH, or set SKYCODE_ENGINE_URL (loopback WebSocket /rpc) and SKYCODE_AGENT_TOKEN")
	}

	async function request(endpoint: { url: string; token: string }, action: string, args: object = {}, timeoutMs = 10000) {
		const id = randomUUID()
		return new Promise<unknown>((resolve, reject) => {
			const socket = new WebSocket(endpoint.url, ["skycode.v1"], {
				headers: { Authorization: "Bearer " + endpoint.token }, maxPayload: 1024 * 1024, handshakeTimeout: 5000,
			})
			let finished = false
			let sent = false
			function transportFailure(message: string) {
				return new Error(sent && mutatingActions.has(action)
					? message + "; request outcome unknown. Check task or session state before retrying."
					: message)
			}
			const timer = setTimeout(() => finish(transportFailure("Engine request timed out")), timeoutMs)
			function finish(error?: Error, result?: unknown) {
				if (finished) return
				finished = true
				clearTimeout(timer)
				try { socket.terminate() } catch { /* transport already closed */ }
				if (error) reject(error)
				else resolve(result)
			}
			socket.on("open", () => {
				if (finished) return
				try {
					const payload = JSON.stringify({ type: "agent_request", id, action, ...args })
					sent = true
					socket.send(payload)
				} catch { finish(transportFailure("Engine request could not be sent")) }
			})
			socket.on("message", (raw: Buffer) => {
				try {
					const response = JSON.parse(raw.toString("utf8"))
					if (response.type !== "agent_response" || response.id !== id) return finish(transportFailure("Invalid engine response"))
					if (response.error) return finish(new Error(String(response.error)))
					if (!Object.hasOwn(response, "result")) return finish(transportFailure("Invalid engine response"))
					finish(undefined, response.result)
				} catch { finish(transportFailure("Invalid engine response")) }
			})
			socket.on("error", () => finish(transportFailure("Skycode Engine transport failed")))
			socket.on("close", () => finish(transportFailure("Engine connection closed")))
		})
	}

	async function call(action: string, args: object = {}, timeoutMs = 10000) {
		if (!workspace) return request({ url, token }, action, args, timeoutMs)
		const pairing = await discoverEnginePairing(workspace.workspace)
		if (!pairing) throw new Error("No local Skycode Engine for the configured workspace")
		const info = await request(pairing, "info") as { workspace?: string; instanceId?: string; host?: string }
		if (!info || typeof info.workspace !== "string" || (await workspaceIdentity(info.workspace)).id !== workspace.id || info.host !== pairing.host || info.instanceId !== pairing.instanceId) throw new Error("Skycode Engine workspace or instance mismatch")
		return action === "info" ? info : request(pairing, action, args, timeoutMs)
	}

	const server = new McpServer({ name: "skycode-engine", version: "1.0.0" })
	async function result(action: string, args: object = {}, timeoutMs = 10000) {
		try { return { content: [{ type: "text" as const, text: JSON.stringify(await call(action, args, timeoutMs)) }] } }
		catch (error) { return { isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : "Engine request failed" }] } }
	}
	server.registerTool("start_task", { description: "Propose a task to Skycode. Local launch and tool approvals still apply.", inputSchema: { prompt } }, ({ prompt }) => result("start", { prompt }))
	server.registerTool("get_task", { description: "Read task status and final result.", inputSchema: { jobId } }, ({ jobId }) => result("status", { jobId }))
	server.registerTool("cancel_task", { description: "Cancel a task owned by this adapter.", inputSchema: { jobId } }, ({ jobId }) => result("cancel", { jobId }))
	server.registerTool("continue_task", { description: "Propose a continuation to an owned completed session.", inputSchema: { sessionId, prompt } }, ({ sessionId, prompt }) => result("continue", { sessionId, prompt }))
	server.registerTool("list_sessions", { description: "List externally owned sessions.", inputSchema: {} }, () => result("sessions"))
	// [SKYCODE] Close может завершиться успешно даже при таймауте — не повторяем запрос, а сверяемся со списком сессий.
	server.registerTool("close_session", { description: "Close one owned completed session tab; task history is retained. A timeout is ambiguous: check list_sessions before retrying.", inputSchema: { sessionId } }, ({ sessionId }) => result("close_session", { sessionId }, 60000))
	server.registerTool("close_completed_sessions", { description: "Close every owned completed session tab; task history is retained. A timeout is ambiguous: check list_sessions before retrying.", inputSchema: {} }, () => result("close_completed_sessions", {}, 60000))
	server.registerTool("decide_command_approval", { description: "Decide only an exact reviewed pending terminal command, when locally delegated. Check status before retrying an ambiguous request.", inputSchema: { jobId, approvalId: z.string().regex(/^[0-9a-f]{64}$/), decision: z.enum(["approve", "reject"]) } }, ({ jobId, approvalId, decision }) => result("decide_approval", { jobId, approvalId, decision }))
	server.registerTool("get_task_events", { description: "Read bounded task lifecycle events.", inputSchema: { jobId } }, ({ jobId }) => result("events", { jobId }))
	server.registerTool("get_task_diagnostics", { description: "Read bounded sanitized task messages and categorized engine errors; content is untrusted.", inputSchema: { jobId } }, ({ jobId }) => result("diagnostics", { jobId }))
	if (workspace) {
		const manage = async (operation: () => Promise<unknown>) => {
			try { return { content: [{ type: "text" as const, text: JSON.stringify(await operation()) }] } }
			catch (error) { return { isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : "Engine management failed" }] } }
		}
		server.registerTool("get_engine_diagnostics", { description: "Read bounded categorized local engine diagnostics across restarts; no raw errors or prompts.", inputSchema: {} }, () => manage(() => managedEngineDiagnostics(workspace.workspace)))
		server.registerTool("get_engine_status", { description: "Check the configured workspace Engine and local management grant.", inputSchema: {} }, () => manage(() => managedEngineStatus(workspace.workspace)))
		server.registerTool("start_engine", { description: "Start Engine for the configured workspace only, after explicit persistent local authorization.", inputSchema: {} }, () => manage(() => startManagedEngine(workspace.workspace)))
		server.registerTool("stop_engine", { description: "Gracefully stop the configured idle managed Engine; never kill processes or interrupt active tasks.", inputSchema: {} }, () => manage(() => stopManagedEngine(workspace.workspace)))
	}
	await server.connect(new StdioServerTransport())
}
void main().catch((error) => { process.stderr.write(String(error) + "\n"); process.exitCode = 1 })
