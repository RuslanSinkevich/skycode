import assert from "node:assert/strict"
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises"
import type { AgentSnapshot } from "./ExternalAgentTasks"
import { describe, it } from "mocha"
import { ExternalAccessServer } from "./ExternalAccessServer"

describe("ExternalAccessServer", () => {
	it("requires local opt-in and rejects replay or cross-job delegated approval", async function () {
		this.timeout(5000)
		for (const delegated of [false, true]) {
			const server = new ExternalAccessServer({ workspace: () => [] })
			let pending = true
			const approvalId = "a".repeat(64)
			try {
				const { port, token } = await server.start(undefined, async () => ({
					sessionId: "owned-session", taskId: "owned-task",
					snapshot: () => ({ status: pending ? "awaiting_user" : "completed", awaiting: pending ? "command" : undefined }),
					cancel: async () => {},
					getApproval: () => pending ? { id: approvalId, type: "command", detail: "git status", canApprove: delegated, requiredApprover: delegated ? "external_controller" : "local_user", reason: "test" } : undefined,
					decideApproval: (id) => {
						if (!pending || id !== approvalId) return false
						pending = false
						return true
					},
				}), false, 0, delegated)
				const base = "http://127.0.0.1:" + port
				const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" }
				const health = await (await fetch(base + "/health", { headers })).json()
				assert.equal(health.agentDelegatedApprovals, delegated)
				const accepted = await fetch(base + "/agent/tasks", { method: "POST", headers, body: '{"prompt":"test"}' })
				const { id } = await accepted.json()
				const endpoint = base + "/agent/tasks/" + id + "/approvals/" + approvalId + "/approve"
				let receipt
				for (let i = 0; i < 80; i++) {
					receipt = await (await fetch(base + "/agent/tasks/" + id, { headers })).json()
					if (receipt.approval) break
					await delay(25)
				}
				assert.equal(receipt?.approval?.detail, "git status")
				assert.equal(receipt?.approval?.canApprove, delegated)
				assert.equal((await fetch(endpoint, { method: "POST" })).status, 401)
				assert.equal((await fetch(endpoint.replace(id, "00000000-0000-4000-8000-000000000001"), { method: "POST", headers })).status, delegated ? 409 : 403)
				assert.equal((await fetch(endpoint, { method: "POST", headers })).status, delegated ? 200 : 403)
				assert.equal((await fetch(endpoint, { method: "POST", headers })).status, delegated ? 409 : 403)
				assert.equal(pending, !delegated)
			} finally { server.dispose() }
		}
	})
	it("authenticates metadata and leaves analysis disabled by default", async () => {
		const server = new ExternalAccessServer({ workspace: () => [{ name: "test", path: "/test" }] })
		try {
			const { port, token } = await server.start()
			const url = "http://127.0.0.1:" + port
			const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" }
			assert.equal((await fetch(url + "/health")).status, 401)
			assert.equal((await fetch(url + "/health", { headers: { Authorization: "Bearer " + "0".repeat(64) } })).status, 401)
			assert.equal((await fetch(url + "/health", { headers: { ...headers, Origin: "https://example.org" } })).status, 403)
			const health = await fetch(url + "/health", { headers })
			assert.equal(health.status, 200)
			assert.equal((await health.json()).agentExecution, false)
			assert.equal((await fetch(url + "/tasks", { method: "POST", headers, body: '{"prompt":"hi"}' })).status, 403)
			assert.equal((await fetch(url + "/agent/tasks", { method: "POST", headers, body: '{"prompt":"hi"}' })).status, 403)
		} finally { server.dispose() }
	})

	it("accepts only explicit bounded prompts and serves completed analysis", async () => {
		const server = new ExternalAccessServer({ workspace: () => [] })
		try {
			const { port, token } = await server.start(() => ({
				model: "test",
				async *stream(prompt) { yield "answer: " + prompt },
				abort() {},
			}))
			const url = "http://127.0.0.1:" + port
			const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" }
			const post = (body: string) => fetch(url + "/tasks", { method: "POST", headers, body })
			assert.equal((await post('{"prompt":"hi","path":"/private"}')).status, 400)
			assert.equal((await post(JSON.stringify({ prompt: "é".repeat(33 * 1024) }))).status, 413)
			const submitted = await post('{"prompt":"hi"}')
			assert.equal(submitted.status, 202)
			const job = await submitted.json()
			await nextTurn()
			const status = await fetch(url + "/tasks/" + job.id, { headers })
			assert.equal(status.status, 200)
			assert.equal((await status.json()).result, "answer: hi")
		} finally { server.dispose() }
	})

	it("invalidates credentials when stopped, including during startup", async () => {
		const server = new ExternalAccessServer({ workspace: () => [] })
		try {
			const pending = server.start()
			server.dispose()
			await assert.rejects(pending, /External access stopped/)
			const first = await server.start()
			assert.equal(server.isRunning(first.token), true)
			server.dispose()
			assert.equal(server.isRunning(first.token), false)
			const second = await server.start()
			assert.notEqual(first.token, second.token)
			const url = "http://127.0.0.1:" + second.port + "/health"
			assert.equal((await fetch(url, { headers: { Authorization: "Bearer " + first.token } })).status, 401)
			assert.equal((await fetch(url, { headers: { Authorization: "Bearer " + second.token } })).status, 200)
		} finally { server.dispose() }
	})

	it("cancels through HTTP and blocks restart until the provider stream settles", async () => {
		let release = () => {}
		let aborts = 0
		const blocked = new Promise<void>((resolve) => { release = resolve })
		const server = new ExternalAccessServer({ workspace: () => [] })
		try {
			const { port, token } = await server.start(() => ({
				model: "test",
				async *stream() { await blocked; yield "ignored" },
				abort() { aborts++ },
			}))
			const url = "http://127.0.0.1:" + port + "/tasks"
			const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" }
			const submit = () => fetch(url, { method: "POST", headers, body: '{"prompt":"hi"}' })
			const accepted = await submit()
			assert.equal(accepted.status, 202)
			const { id } = await accepted.json()
			const cancelled = await fetch(url + "/" + id + "/cancel", { method: "POST", headers })
			assert.equal(cancelled.status, 200)
			assert.equal((await cancelled.json()).status, "cancelled")
			assert.equal((await submit()).status, 409)
			server.dispose()
			await assert.rejects(server.start(), /draining/)
			assert.equal(aborts, 1)
			release()
			await nextTurn()
			await server.start()
		} finally { release(); server.dispose() }
	})
	it("exposes agent mode only with explicit enablement and tracks the owned task over HTTP", async function () {
		this.timeout(5000)
		const server = new ExternalAccessServer({ workspace: () => [] })
		let approve = () => {}
		const consent = new Promise<void>((resolve) => { approve = resolve })
		let state: AgentSnapshot = { status: "awaiting_user", awaiting: "command" }
		let launches = 0
		let cancellations = 0
		try {
			const { port, token } = await server.start(undefined, async (prompt, signal) => {
				launches++
				assert.equal(prompt, "test agent")
				await consent
				if (signal.aborted) return undefined
				return { sessionId: "owned-session", taskId: "owned-task", snapshot: () => state, cancel: async () => { cancellations++ } }
			})
			const url = "http://127.0.0.1:" + port
			const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" }
			const post = (body: object) => fetch(url + "/agent/tasks", { method: "POST", headers, body: JSON.stringify(body) })
			const health = await (await fetch(url + "/health", { headers })).json()
			assert.equal(health.agentExecution, true)
			assert.equal(health.agentRequiresLocalApproval, true)
			assert.equal(health.agentSandbox, false)
			assert.equal((await fetch(url + "/tasks", { method: "POST", headers, body: '{"prompt":"hi"}' })).status, 403)
			assert.equal((await fetch(url + "/agent/tasks", { method: "POST", body: '{"prompt":"hi"}' })).status, 401)
			assert.equal((await post({ prompt: "test agent", mode: "act" })).status, 400)
			assert.equal((await post({ prompt: "x".repeat(4097) })).status, 413)
			assert.equal((await post({ prompt: "hidden\u202e" })).status, 400)
			assert.equal(launches, 0)
			const accepted = await post({ prompt: "test agent" })
			assert.equal(accepted.status, 202)
			const job = await accepted.json()
			assert.equal(job.status, "awaiting_launch_approval")
			assert.equal((await post({ prompt: "test agent" })).status, 409)
			assert.equal((await fetch(url + "/agent/tasks/" + job.id + "/approve", { method: "POST", headers })).status, 404)
			assert.equal((await fetch(url + "/agent/tasks/" + job.id)).status, 401)
			approve()
			const get = async () => (await fetch(url + "/agent/tasks/" + job.id, { headers })).json()
			const until = async (status: string) => {
				for (let i = 0; i < 80; i++) {
					const current = await get()
					if (current.status === status) return current
					await delay(25)
				}
				throw new Error("Expected agent state: " + status)
			}
			const awaiting = await until("awaiting_user")
			assert.equal(awaiting.awaiting, "command")
			assert.equal(awaiting.sessionId, "owned-session")
			state = { status: "completed", result: "receipt" }
			assert.equal((await until("completed")).result, "receipt")
			assert.equal((await fetch(url + "/agent/tasks/" + job.id + "/cancel", { method: "POST", headers })).status, 200)
			assert.equal(cancellations, 0)
		} finally { approve(); server.dispose() }
	})

	it("cancels the exact pending agent job through HTTP without accepting remote approvals", async function () {
		this.timeout(5000)
		const server = new ExternalAccessServer({ workspace: () => [] })
		let resolveConsent = () => {}
		const consent = new Promise<void>((resolve) => { resolveConsent = resolve })
		let launched = false
		try {
			const { port, token } = await server.start(undefined, async (_prompt, signal) => {
				await consent
				if (!signal.aborted) launched = true
				return undefined
			})
			const url = "http://127.0.0.1:" + port + "/agent/tasks"
			const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" }
			const accepted = await fetch(url, { method: "POST", headers, body: '{"prompt":"test"}' })
			assert.equal(accepted.status, 202)
			const { id } = await accepted.json()
			const cancelled = await fetch(url + "/" + id + "/cancel", { method: "POST", headers })
			assert.equal(cancelled.status, 200)
			assert.equal((await cancelled.json()).status, "cancelling")
			resolveConsent()
			await nextTurn()
			assert.equal((await (await fetch(url + "/" + id, { headers })).json()).status, "cancelled")
			assert.equal(launched, false)
		} finally { resolveConsent(); server.dispose() }
	})
	it("lists only owned sessions, continues by ID and exposes bounded progress events", async function () {
		this.timeout(5000)
		const server = new ExternalAccessServer({ workspace: () => [] })
		const sessionId = "external_00000000-0000-4000-8000-000000000001"
		let continued = 0
		try {
			const { port, token } = await server.start(undefined, async () => ({
				sessionId, taskId: sessionId,
				snapshot: () => ({ status: "completed", result: "first" }),
				cancel: async () => {},
				canContinue: () => true,
				continue: async () => {
					continued++
					return { sessionId, taskId: sessionId, snapshot: () => ({ status: "completed", result: "second" }), cancel: async () => {} }
				},
			}), false)
			const url = "http://127.0.0.1:" + port
			const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" }
			const post = (endpoint: string) => fetch(url + endpoint, { method: "POST", headers, body: '{"prompt":"test"}' })
			const get = async (endpoint: string) => (await fetch(url + endpoint, { headers })).json()
			const health = await get("/health")
			assert.equal(health.agentTrustedSession, true)
			assert.equal(health.agentRequiresLocalApproval, false)
			assert.equal((await fetch(url + "/agent/sessions")).status, 401)
			assert.deepEqual((await get("/agent/sessions")).sessions, [])
			assert.equal((await post("/agent/sessions/" + sessionId + "/tasks")).status, 409)
			const first = await (await post("/agent/tasks")).json()
			await nextTurn()
			assert.equal((await get("/agent/tasks/" + first.id)).result, "first")
			assert.equal((await get("/agent/sessions")).sessions[0].sessionId, sessionId)
			const second = await (await post("/agent/sessions/" + sessionId + "/tasks")).json()
			await nextTurn()
			assert.equal(continued, 1)
			assert.equal((await get("/agent/tasks/" + second.id)).result, "second")
			assert.equal((await get("/agent/tasks/" + first.id)).result, "first")
			assert.equal((await get("/agent/tasks/" + second.id + "/events")).events.at(-1).status, "completed")
		} finally { server.dispose() }
	})

})
