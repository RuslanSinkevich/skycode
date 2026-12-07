import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, realpath, rename, unlink, writeFile, lstat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

export type EngineHost = "standalone" | "embedded"
export interface EnginePairing { protocol: 2; url: string; token: string; instanceId: string; host: EngineHost }

export async function workspaceIdentity(input: string) {
	const workspace = await realpath(input)
	const normalized = process.platform === "win32" ? workspace.toLowerCase() : workspace
	return { workspace, normalized, id: createHash("sha256").update(normalized).digest("hex") }
}

export async function readLocalRecord(filename: string): Promise<unknown | undefined> {
	try {
		const info = await lstat(filename)
		if (!info.isFile() || info.size > 16384) throw new Error("Invalid local Engine record")
		if (process.platform !== "win32" && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())) throw new Error("Unsafe local Engine record permissions")
		return JSON.parse(await readFile(filename, "utf8"))
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
		throw error
	}
}

function pairingPath(id: string, host: EngineHost) {
	return path.join(os.homedir(), ".skycode", "external-access", "v2", id + "." + host + ".json")
}

export async function discoverEnginePairing(input: string, onlyHost?: EngineHost): Promise<EnginePairing | undefined> {
	const { id } = await workspaceIdentity(input)
	for (const host of onlyHost ? [onlyHost] : ["standalone", "embedded"] as const) {
		const raw = await readLocalRecord(pairingPath(id, host))
		if (raw === undefined) continue
		const value = raw as Partial<EnginePairing> | null
		if (!value || value.protocol !== 2 || value.host !== host || typeof value.url !== "string" || !/^ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/rpc$/.test(value.url) || typeof value.token !== "string" || !/^[a-f0-9]{64}$/.test(value.token) || typeof value.instanceId !== "string" || !/^[a-f0-9]{32}$/.test(value.instanceId)) throw new Error("Invalid Engine pairing receipt")
		return value as EnginePairing
	}
	return undefined
}

/** Publish only the restricted agent token, never the browser owner credential. */
export async function publishEnginePairing(
	discovery: { workspace: string; host: EngineHost },
	url: string,
	token: string,
	instanceId: string,
) {
	const { id } = await workspaceIdentity(discovery.workspace)
	const filename = pairingPath(id, discovery.host)
	await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 })
	const temporary = filename + "." + randomUUID() + ".tmp"
	const contents = JSON.stringify({ protocol: 2, url, token, instanceId, host: discovery.host })
	try {
		await writeFile(temporary, contents, { flag: "wx", mode: 0o600 })
		await rename(temporary, filename)
	} finally {
		await unlink(temporary).catch(() => {})
	}
	return async () => {
		// Do not intentionally remove a newer instance's receipt. The live token
		// and workspace handshake remain authoritative even after an unclean exit.
		try {
			if (await readFile(filename, "utf8") === contents) await unlink(filename)
		} catch {
			// Revocation is enforced by shutting down the listener.
		}
	}
}
