import { managedEngineStatus, type ManagedStatus } from "@/engine/EngineManager"
import type { EmbeddedAccessStatus } from "@/shared/WebviewMessage"

/** Local workspace preference; explicit pairing is still mandatory. */
export function requiresEmbeddedLaunchApproval(value: unknown): boolean {
	return value === true
}

/** Actual local listener state, never pairing credentials. */
export function getEmbeddedAccessStatus(
	starting: boolean,
	stopping: boolean,
	server?: { mcp: boolean; busy: boolean },
): EmbeddedAccessStatus {
	if (stopping) return { state: "stopping", busy: true }
	if (server) return { state: server.mcp ? "mcp" : "browser", busy: server.busy }
	return { state: starting ? "starting" : "closed", busy: starting }
}

type StandaloneStatus =
	| Omit<Extract<ManagedStatus, { running: true }>, "instanceId" | "host">
	| Pick<Extract<ManagedStatus, { running: false }>, "running" | "granted">

export type EngineSettingsStatus = {
	available: boolean
	embedded: true
	standalone?: StandaloneStatus
	error?: boolean
}

function publicStatus(status: ManagedStatus): StandaloneStatus {
	if (!status.running) return { running: false, granted: status.granted }
	return {
		running: true,
		granted: status.granted,
		managed: status.managed,
		busy: status.busy,
		busyReasons: status.busyReasons,
		llmLoad: status.llmLoad,
	}
}

/** Local settings only: never serialize pairing credentials, URLs, paths or instance IDs. */
export function createEngineSettingsStatusReader(read = managedEngineStatus) {
	let request: { workspace: string; promise: Promise<EngineSettingsStatus>; expires: number } | undefined
	return async (workspace: string | undefined): Promise<EngineSettingsStatus> => {
		if (!workspace) {
			request = undefined
			return { available: false, embedded: true }
		}
		if (request?.workspace === workspace && request.expires > Date.now()) return request.promise
		const current = {
			workspace,
			expires: Infinity,
			promise: Promise.resolve()
				.then(() => read(workspace))
				.then(
					(status) =>
						!status.running && status.receiptPresent
							? { available: true, embedded: true as const, error: true }
							: { available: true, embedded: true as const, standalone: publicStatus(status) },
					() => ({ available: true, embedded: true as const, error: true }),
				),
		}
		request = current
		void current.promise.then(() => {
			current.expires = Date.now() + 1000
		})
		return current.promise
	}
}
