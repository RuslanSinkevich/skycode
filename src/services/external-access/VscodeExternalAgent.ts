import { randomUUID } from "node:crypto"
import type { Controller } from "../../core/controller"
import type { Task } from "../../core/task"
import { deriveExternalAgentStatus } from "./agentStatus"
import type { ExternalAgentHandle, ExternalAgentLauncher } from "./ExternalAgentTasks"

/**
 * A remote request is only a proposal. The local operator sees the exact prompt
 * and explicitly starts a normal Skycode task. No approval response is exposed.
 * Existing tool permissions, hooks, providers and auto-approval settings apply;
 * this is deliberately not a read-only or filesystem sandbox.
 */
export interface ExternalAgentHost {
	workspaceMatches: () => boolean
	warn: (message: string) => void
	confirm: (message: string, detail: string) => Promise<boolean>
}

export function createVscodeExternalAgent(
	controller: Controller,
	approvedRoot: string,
	host: ExternalAgentHost,
	requiresApproval = true,
): ExternalAgentLauncher {
	const workspaceMatches = () => host.workspaceMatches()
	return async (prompt, signal) => {
		if (signal.aborted || !workspaceMatches()) return undefined
		const expectedMode = controller.stateManager.getGlobalSettingsKey("mode")
		// The legacy YOLO Plan -> Act switch addresses the active tab, not the calling Task.
		// Until that core path is session-scoped, only start external engineering jobs in write modes.
		if (expectedMode !== "act" && expectedMode !== "debug") {
			host.warn("Skycode: select Act or Debug mode locally before starting an external agent task.")
			return undefined
		}
		const consent = !requiresApproval || await host.confirm(
			"Start a task requested by an external Skycode client?",
			"Workspace: " + approvedRoot + "\nMode: " + expectedMode +
				"\n\nThis task may read/edit files, execute commands and invoke hooks/MCP under your normal Skycode settings, including auto-approval. The client receives the final result. This is not a sandbox.\n\nRequested prompt:\n" + prompt,
		)
		if (!consent || signal.aborted || !workspaceMatches()) return undefined
		const sessionId = "external_" + randomUUID()
		let task: Task | undefined
		let settled: "resolved" | "rejected" | undefined
		try {
			await controller.initTask(prompt, undefined, undefined, undefined, {
				sessionId,
				externalLaunch: {
					signal,
					workspacePath: approvedRoot,
					validateWorkspace: workspaceMatches,
					expectedMode,
					onStarted: (started, completion) => {
						task = started
						void completion.then(
							() => { settled = "resolved" },
							() => { settled = "rejected" },
						)
					},
				},
			})
			const ownedTask = task
			if (!ownedTask) throw new Error("External task was not created")
			const makeHandle = (afterTs?: number): ExternalAgentHandle => {
				let receipt: number | undefined
				const owned = () => controller.sessionManager.get(sessionId)?.task === ownedTask
				const ready = () => {
					const last = ownedTask.messageStateHandler.getSkycodeMessages().at(-1)
					return workspaceMatches() && owned() && !settled && !ownedTask.taskState.abort &&
						!ownedTask.taskState.abandoned && receipt !== undefined && last !== undefined && last.ts === receipt &&
						last.type === "ask" && last.ask === "completion_result" && !last.partial
				}
				return {
					sessionId,
					taskId: ownedTask.taskId,
					snapshot: () => {
						const all = ownedTask.messageStateHandler.getSkycodeMessages()
						const offset = afterTs === undefined ? 0 : all.findIndex((m) => m.ts === afterTs) + 1
						if (afterTs !== undefined && offset === 0) throw new Error("Session history changed")
						const messages = all.slice(offset)
						const state = deriveExternalAgentStatus({
							owned: owned(),
							aborted: ownedTask.taskState.abort || ownedTask.taskState.abandoned,
							queued: ownedTask.taskState.isWaitingForApiSlot,
							messages,
							settled,
						})
						const last = messages.at(-1)
						if (state.status === "completed" && last?.type === "ask" && last.ask === "completion_result" && !last.partial) {
							receipt = last.ts
						}
						return { ...state, progress: last ? { timestamp: last.ts, kind: last.type === "ask" ? last.ask ?? "ask" : last.say ?? "say" } : undefined }
					},
					canContinue: ready,
					continue: async (nextPrompt, nextSignal) => {
						if (nextSignal.aborted || !ready() || controller.stateManager.getGlobalSettingsKey("mode") !== expectedMode) return undefined
						const approved = !requiresApproval || await host.confirm(
							"Continue an external Skycode task?",
							"Workspace: " + approvedRoot + "\nSession: " + sessionId + "\nMode: " + expectedMode +
								"\n\nNormal Skycode permissions apply. Requested prompt:\n" + nextPrompt,
						)
						if (!approved || nextSignal.aborted || !ready() || controller.stateManager.getGlobalSettingsKey("mode") !== expectedMode) return undefined
						const previousTs = receipt!
						await ownedTask.handleWebviewAskResponse("messageResponse", nextPrompt, undefined, undefined, String(previousTs))
						return makeHandle(previousTs)
					},
					cancel: () => controller.stopExternalTask(sessionId, ownedTask),
				}
			}
			return makeHandle()
		} catch (error) {
			if (task) await controller.stopExternalTask(sessionId, task)
			throw error
		}
	}
}
