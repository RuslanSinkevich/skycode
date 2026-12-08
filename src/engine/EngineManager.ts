import { spawn } from "node:child_process"
import { mkdir, rename, unlink, writeFile, stat } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import os from "node:os"
import path from "node:path"
import type { ApiLoadSnapshot } from "@/core/session/ApiSlotLimiter"
import { readEngineJournal } from "./EngineJournal"
import { discoverEnginePairing, readLocalRecord, workspaceIdentity, type EnginePairing } from "./EnginePairing"

function localPath(id: string, suffix: "grant" | "ui") {
	return path.join(os.homedir(), ".skycode", "engine-management", "v1", id + "." + suffix + ".json")
}

async function writeRecord(filename: string, value: unknown) {
	await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 })
	const temporary = filename + "." + randomUUID() + ".tmp"
	try {
		await writeFile(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 })
		await rename(temporary, filename)
	} finally {
		await unlink(temporary).catch(() => {})
	}
}

/** Only the explicit local CLI consent path calls this function. Never expose through MCP. */
export async function authorizeManagedWorkspace(input: string) {
	const { workspace, id } = await workspaceIdentity(input)
	await writeRecord(localPath(id, "grant"), { version: 1, workspace, managed: true })
}

export async function isManagedWorkspace(input: string) {
	const { normalized, id } = await workspaceIdentity(input)
	const grant = await readLocalRecord(localPath(id, "grant")) as { version?: number; workspace?: string; managed?: boolean } | undefined
	if (!grant) return false
	if (grant.version !== 1 || grant.managed !== true || typeof grant.workspace !== "string") throw new Error("Invalid local workspace grant")
	const stored = process.platform === "win32" ? grant.workspace.toLowerCase() : grant.workspace
	if (stored !== normalized) throw new Error("Managed workspace grant mismatch")
	return true
}

export async function revokeManagedWorkspace(input: string) {
	const { id } = await workspaceIdentity(input)
	const status = await managedEngineStatus(input)
	if (status.running && status.managed) throw new Error("Stop the managed Engine before revoking its grant")
	await unlink(localPath(id, "grant")).catch(error => {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
	})
}

/** Local browser credential is never returned by MCP tools. */
export async function publishLocalUi(input: string, url: string, instanceId: string) {
	const { id } = await workspaceIdentity(input)
	const filename = localPath(id, "ui")
	const value = { version: 1, url, instanceId }
	await writeRecord(filename, value)
	return async () => {
		try {
			const current = await readLocalRecord(filename) as { instanceId?: string } | undefined
			if (current?.instanceId === instanceId) await unlink(filename)
		} catch { /* listener revocation is authoritative */ }
	}
}

export async function localUiUrl(input: string) {
	const { id } = await workspaceIdentity(input)
	const status = await managedEngineStatus(input)
	if (!status.running || !status.managed) throw new Error("No managed Engine is running")
	const receipt = await readLocalRecord(localPath(id, "ui")) as { version?: number; url?: string; instanceId?: string } | undefined
	if (!receipt || receipt.version !== 1 || receipt.instanceId !== status.instanceId || typeof receipt.url !== "string" ||
		!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/#token=[a-f0-9]{64}$/.test(receipt.url)) throw new Error("Local browser receipt unavailable")
	return receipt.url
}

async function control(pairing: EnginePairing, method: "GET" | "POST") {
	const address = new URL(pairing.url)
	address.protocol = "http:"
	address.pathname = method === "GET" ? "/control/status" : "/control/stop"
	let response: Response
	try {
		response = await fetch(address, { method, headers: { Authorization: "Bearer " + pairing.token }, redirect: "error", signal: AbortSignal.timeout(2000) })
	} catch { throw new Error("Engine control endpoint unavailable") }
	if (!response.ok) throw new Error("Engine control request rejected (" + response.status + ")")
	return response
}

export type ManagedStatus = { running: false; granted: boolean; receiptPresent: boolean } |
	{ running: true; granted: boolean; managed: boolean; busy: boolean; busyReasons?: string[]; llmLoad?: ApiLoadSnapshot; instanceId: string; host: "standalone" | "embedded" }

/** [SKYCODE] Фиксированный allowlist кодов занятости Engine (см. EngineWebSocketServer/Controller). */
const BUSY_REASON_CODES: readonly string[] = [
	"external-agent", "owner-client", "background-command", "cancelling",
	"materializing", "tab-running", "tab-queued", "tab-awaiting",
]

/**
 * Поле busyReasons приходит как unknown: допускаются только уникальные строки из allowlist
 * и согласованность с busy. Отсутствует — undefined (старый Engine без поля).
 */
function parseBusyReasons(value: unknown, busy: boolean): string[] | undefined {
	if (value === undefined) return undefined
	if (!Array.isArray(value) || value.some((code) => typeof code !== "string" || !BUSY_REASON_CODES.includes(code))) {
		throw new Error("Invalid Engine busy status")
	}
	const reasons = [...new Set(value as string[])]
	if (reasons.length !== value.length || (reasons.length > 0) !== busy) throw new Error("Invalid Engine busy status")
	return reasons
}

/** Accept only bounded non-sensitive scheduler metrics; old Engines omit them. */
function parseLlmLoad(value: unknown): ApiLoadSnapshot | undefined {
	if (value === undefined) return undefined
	if (!value || typeof value !== "object") throw new Error("Invalid Engine LLM load")
	const v = value as Record<string, unknown>
	const number = (key: string, minimum = 0) => {
		const n = v[key]
		if (typeof n !== "number" || !Number.isSafeInteger(n) || n < minimum) throw new Error("Invalid Engine LLM load")
		return n
	}
	const activeRequests = number("activeRequests")
	const queuedRequests = number("queuedRequests")
	const activeEstimatedTokens = number("activeEstimatedTokens")
	const queuedEstimatedTokens = number("queuedEstimatedTokens")
	const tokenBudget = number("tokenBudget", 1)
	const currentLimit = number("currentLimit", 1)
	const maxLimit = number("maxLimit", 1)
	if (maxLimit > 3 || currentLimit > maxLimit || activeRequests > maxLimit || typeof v.adaptive !== "boolean") {
		throw new Error("Invalid Engine LLM load")
	}
	return { activeRequests, queuedRequests, activeEstimatedTokens, queuedEstimatedTokens, tokenBudget, currentLimit, maxLimit, adaptive: v.adaptive }
}

export async function managedEngineStatus(input: string): Promise<ManagedStatus> {
	const identity = await workspaceIdentity(input)
	const granted = await isManagedWorkspace(identity.workspace)
	const pairing = await discoverEnginePairing(identity.workspace, "standalone")
	if (!pairing) return { running: false, granted, receiptPresent: false }
	let response: Response
	try { response = await control(pairing, "GET") }
	catch (error) {
		if (error instanceof Error && error.message === "Engine control endpoint unavailable") return { running: false, granted, receiptPresent: true }
		throw error
	}
	const info = await response.json() as { workspace?: string; instanceId?: string; host?: string; managed?: boolean; busy?: boolean; busyReasons?: unknown; llmLoad?: unknown }
	if (!info || typeof info.workspace !== "string" || (await workspaceIdentity(info.workspace)).id !== identity.id ||
		info.instanceId !== pairing.instanceId || info.host !== pairing.host || typeof info.managed !== "boolean" || typeof info.busy !== "boolean") {
		throw new Error("Engine control identity mismatch")
	}
	const busyReasons = parseBusyReasons(info.busyReasons, info.busy)
	const llmLoad = parseLlmLoad(info.llmLoad)
	return {
		running: true, granted, managed: info.managed, busy: info.busy,
		...(busyReasons ? { busyReasons } : {}), ...(llmLoad ? { llmLoad } : {}), instanceId: pairing.instanceId, host: pairing.host,
	}
}

export async function startManagedEngine(input: string, enginePath = path.join(__dirname, "engine.js")): Promise<ManagedStatus> {
	const { workspace, id } = await workspaceIdentity(input)
	const initial = await managedEngineStatus(workspace)
	if (!initial.granted) throw new Error("Local owner must authorize this workspace before managed launch")
	if (initial.running) {
		if (!initial.managed) throw new Error("A manually launched Engine is already running; stop it locally first")
		return initial
	}
	// A paired editor owns this workspace. Never spawn a second engine behind it.
	// An unverified/stale receipt is not authorization to start another writer.
	if (await discoverEnginePairing(workspace, "embedded")) throw new Error("VS Code Engine is paired; use it or stop its access locally before standalone launch")
	// Never remove another process's lock or kill by PID. Engine owns its storage lock.
	const folder = path.join(os.homedir(), ".skycode", "engine-management", "v1")
	await mkdir(folder, { recursive: true, mode: 0o700 })
	const launchFile = path.join(folder, id + ".launch.json")
	const launchId = randomUUID()
	const child = spawn(process.execPath, [enginePath, workspace, "--external-agent", "--managed"], {
		cwd: workspace, detached: true, stdio: "ignore", windowsHide: true,
		env: { ...process.env, SKYCODE_LAUNCH_ID: launchId },
	})
	let failed = false
	child.once("error", () => { failed = true })
	child.once("exit", () => { failed = true })
	child.unref()
	for (let attempt = 0; attempt < 40; attempt++) {
		const status = await managedEngineStatus(workspace)
		if (status.running && status.managed) return status
		if (failed) break
		await delay(250)
	}
	let detail = ""
	try {
		const record = await readLocalRecord(launchFile) as { launchId?: string; category?: string } | undefined
		if (record?.launchId === launchId && typeof record.category === "string" && ["storage-lock", "credential-storage", "storage-access", "startup-failed"].includes(record.category)) detail = " (" + record.category + ")"
	} catch { /* generic failure remains safe */ }
	throw new Error("Managed Engine did not become ready" + detail + "; no process was forcibly stopped.")
}

export async function stopManagedEngine(input: string): Promise<ManagedStatus> {
	const { workspace, id } = await workspaceIdentity(input)
	const current = await managedEngineStatus(workspace)
	if (!current.running) return current
	if (!current.managed || current.busy) throw new Error("Only an idle managed Engine can be stopped remotely")
	const pairing = await discoverEnginePairing(workspace, "standalone")
	if (!pairing || pairing.instanceId !== current.instanceId) throw new Error("Engine instance changed")
	await control(pairing, "POST")
	for (let attempt = 0; attempt < 40; attempt++) {
		const status = await managedEngineStatus(workspace)
		if (!status.running) {
			const lock = path.join(os.homedir(), ".skycode", "engine", id, "engine.lock")
			const locked = await stat(lock).then(() => true, error => {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
				throw error
			})
			if (!locked) return status
		} else if (status.instanceId !== current.instanceId) throw new Error("Engine instance changed during stop")
		await delay(250)
	}
	throw new Error("Managed Engine shutdown did not finish; no forced termination was attempted")
}

/** Fixed startup error categories, never raw provider output or credential contents. */
export async function recordManagedLaunchFailure(workspace: string, error: unknown) {
	const launchId = process.env.SKYCODE_LAUNCH_ID
	if (!launchId || !/^[a-f0-9-]{36}$/.test(launchId)) return
	const { id } = await workspaceIdentity(workspace)
	const message = error instanceof Error ? error.message : ""
	const category = /engine\.lock|locked by a live|lock recovery/i.test(message) ? "storage-lock" :
		/credential storage|keyring|protected state|OS protection/i.test(message) ? "credential-storage" :
		/EPERM|EACCES|EBUSY|ENOSPC/.test(message) ? "storage-access" : "startup-failed"
	await writeRecord(path.join(os.homedir(), ".skycode", "engine-management", "v1", id + ".launch.json"), { launchId, category })
}

export async function managedEngineDiagnostics(input: string) {
	const { workspace, id } = await workspaceIdentity(input)
	if (!(await isManagedWorkspace(workspace))) throw new Error("Local owner must authorize this workspace before managed diagnostics")
	return { entries: await readEngineJournal(path.join(os.homedir(), ".skycode", "engine", id)), logScope: "engine-wide", rawDetails: false }
}
