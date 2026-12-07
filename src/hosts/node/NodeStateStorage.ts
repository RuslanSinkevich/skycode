import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { atomicWriteFile } from "@/core/storage/atomic-write"
import { acquireEngineLock } from "./NodeEngineLock"
import { openPlatformProtection, type PlatformProtection } from "./NodePlatformStorage"
import type { StateStorageContext } from "@/core/storage/utils/state-helpers"

export class JsonStateStore {
	private values: Record<string, unknown>
	private tail: Promise<void> = Promise.resolve()

	private constructor(
		private readonly filename: string,
		values: Record<string, unknown>,
	) {
		this.values = Object.assign(Object.create(null), values)
	}

	static async load(filename: string): Promise<JsonStateStore> {
		try {
			const value = JSON.parse(await readFile(filename, "utf8"))
			if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid engine state")
			return new JsonStateStore(filename, value)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
			return new JsonStateStore(filename, {})
		}
	}

	get<T>(key: string): T | undefined
	get<T>(key: string, defaultValue: T): T
	get<T>(key: string, defaultValue?: T): T | undefined {
		return Object.hasOwn(this.values, key) ? (this.values[key] as T) : defaultValue
	}

	update(key: string, value: unknown): Promise<void> {
		const task = this.tail
			.catch(() => {})
			.then(async () => {
				const next = Object.assign(Object.create(null), this.values)
				if (value === undefined) delete next[key]
				else next[key] = value
				await atomicWriteFile(this.filename, JSON.stringify(next))
				this.values = next
			})
		this.tail = task
		return task
	}

	async flush(): Promise<void> {
		await this.tail
	}
}

/** One writer per data directory. Protected values use OS-backed encryption; memory-only mode must be explicitly selected. */
export async function openNodeStateStorage(
	directory: string,
	options: { memoryOnly?: boolean; protection?: PlatformProtection } = {},
) {
	await mkdir(directory, { recursive: true, mode: 0o700 })
	const lockPath = path.join(directory, "engine.lock")
	const releaseLock = await acquireEngineLock(lockPath)
	let closed = false
	const values = new Map<string, string>()
	let protection: Promise<PlatformProtection> | undefined
	let protectedTail: Promise<void> = Promise.resolve()
	const serialize = (operation: () => Promise<void>) => {
		const task = protectedTail.catch(() => {}).then(operation)
		protectedTail = task
		return task
	}
	try {
		const globalState = await JsonStateStore.load(path.join(directory, "global.json"))
		const workspaceState = await JsonStateStore.load(path.join(directory, "workspace.json"))
		const protectedState = options.memoryOnly ? undefined : await JsonStateStore.load(path.join(directory, "protected.json"))
		const getProtection = () =>
			(protection ??= (options.protection ? Promise.resolve(options.protection) : openPlatformProtection(directory)).catch(
				(error) => {
					protection = undefined
					throw error
				},
			))
		const context = {
			globalState,
			workspaceState,
			globalStorageUri: { fsPath: directory },
			secrets: {
				get: async (key: string) => {
					await protectedTail.catch(() => {})
					if (!protectedState) return values.get(key)
					const encrypted = protectedState.get<string>(key)
					return encrypted === undefined ? undefined : (await getProtection()).decrypt(encrypted, key)
				},
				store: async (key: string, value: string) => {
					if (!protectedState) values.set(key, value)
					else
						await serialize(async () => protectedState.update(key, await (await getProtection()).encrypt(value, key)))
				},
				delete: async (key: string) => {
					if (!protectedState) values.delete(key)
					else
						await serialize(async () => {
							if (protectedState.get(key) !== undefined) await protectedState.update(key, undefined)
						})
				},
			},
		} satisfies StateStorageContext & { globalStorageUri: { fsPath: string } }
		return {
			context,
			async close() {
				if (closed) return
				closed = true
				try {
					await protectedTail
					await Promise.all([globalState.flush(), workspaceState.flush(), protectedState?.flush()])
				} finally {
					values.clear()
					await releaseLock()
				}
			},
		}
	} catch (error) {
		await releaseLock()
		throw error
	}
}
