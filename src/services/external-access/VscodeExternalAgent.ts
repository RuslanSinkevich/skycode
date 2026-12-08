import { createHash, randomUUID } from "node:crypto"
import { getContextUsageLimits } from "../../core/context/context-management/context-window-utils"
import type { Controller } from "../../core/controller"
import type { Task } from "../../core/task"
import { diagnosticMessages, lastReportedContextUsage } from "../../engine/EngineDiagnostics"
import { Logger } from "../../shared/services/Logger"
import { completionReceiptKind, deriveExternalAgentStatus } from "./agentStatus"
import type { AgentApproval, ExternalAgentHandle, ExternalAgentLauncher } from "./ExternalAgentTasks"

/**
 * A remote request is only a proposal. The local operator sees the exact prompt
 * unless a locally selected trust mode permits the launch. Delegated decisions
 * are limited to the exact pending command of the owned Task.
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
	delegatesApprovals = false,
	sharesDiagnostics = false,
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
				"\n\nThis task may read/edit files, execute commands and invoke hooks/MCP under your normal Skycode settings, including auto-approval. The client receives the final result. This is not a sandbox.\n" + (sharesDiagnostics ? "The client also receives filtered assistant-visible progress and categorized engine warnings/errors. Filtering is best effort.\n" : "") + "\nRequested prompt:\n" + prompt,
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
			const makeHandle = (afterTs?: number, jobSignal = signal): ExternalAgentHandle => {
				let receipt: number | undefined
				let recoveryUsed = false
				const diagnosticSince = afterTs === undefined ? 0 : afterTs + 1
				const owned = () => controller.sessionManager.get(sessionId)?.task === ownedTask
				const pending = () => {
					if (!workspaceMatches() || !owned() || settled || ownedTask.taskState.abort || ownedTask.taskState.abandoned ||
						controller.stateManager.getGlobalSettingsKey("mode") !== expectedMode) return undefined
					const last = ownedTask.messageStateHandler.getSkycodeMessages().at(-1)
					if (!last || last.type !== "ask" || !last.ask || last.partial ||
						last.ask === "completion_result" || last.ask === "resume_task" || last.ask === "resume_completed_task") return undefined
					const gateId = ownedTask.approvalGate.pendingId(last.ts, last.ask)
					if (!gateId) return undefined
					const detail = last.ask === "command" && typeof last.text === "string" &&
						Buffer.byteLength(last.text, "utf8") <= 8192 && !/[\x00-\x1f\x7f-\x9f\p{Cf}]/u.test(last.text)
						? last.text : undefined
					const id = createHash("sha256").update(JSON.stringify([gateId, last.ask, last.text])).digest("hex")
					const canApprove = delegatesApprovals && last.ask === "command" && !!detail
					const approval: AgentApproval = {
						id, type: last.ask, canApprove, detail,
						requiredApprover: canApprove ? "external_controller" : "local_user",
						reason: canApprove ? "Exact command requires delegated approval" : "Local Skycode approval required",
					}
					return { approval, gateId, ts: last.ts }
				}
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
							if (completionReceiptKind(messages) === "plain") {
								// An external job must explicitly finish. Keep ordinary human chat unchanged.
								if (jobSignal.aborted || !workspaceMatches() || !owned() || settled ||
									ownedTask.taskState.abort || ownedTask.taskState.abandoned ||
									controller.stateManager.getGlobalSettingsKey("mode") !== expectedMode) {
									return { status: "stopped" }
								}
								const gateId = ownedTask.approvalGate.pendingId(last.ts, "completion_result")
								if (!gateId) return { status: "running" }
								if (recoveryUsed) return { status: "failed", error: "Agent returned text without explicit completion after one recovery attempt", cleanupRequired: true }
								const resumed = ownedTask.approvalGate.resolvePending(last.ts, "completion_result", gateId, {
									response: "messageResponse",
									text: "[RECOVERY] Your last reply did not explicitly finish the assigned task. Continue the original task using the necessary permitted tools, or call attempt_completion with your verified result or a clear blocker. Do not merely announce an action. Do not bypass permissions.",
								})
								if (resumed) {
									ownedTask.taskState.toolDiagnostics.record("recovery", "text-only-nudge", { request: ownedTask.taskState.apiRequestCount, mistakes: ownedTask.taskState.consecutiveMistakeCount })
									recoveryUsed = true
									afterTs = last.ts
								}
								return { status: "running" }
							}
							receipt = last.ts
						}
						let contextUsage: ReturnType<typeof lastReportedContextUsage>
						if (sharesDiagnostics && workspaceMatches() && owned()) {
							try {
								contextUsage = lastReportedContextUsage(all, getContextUsageLimits(ownedTask.api,
									controller.stateManager.getGlobalSettingsKey("autoCondenseThreshold")))
							} catch { /* Observation must not interrupt the owned task. */ }
						}
						return { ...state, contextUsage, progress: last ? { timestamp: last.ts, kind: last.type === "ask" ? last.ask ?? "ask" : last.say ?? "say" } : undefined }
					},
					diagnostics: () => {
						if (!sharesDiagnostics || !workspaceMatches() || !owned()) return []
						const all = ownedTask.messageStateHandler.getSkycodeMessages()
						const offset = afterTs === undefined ? 1 : all.findIndex((m) => m.ts === afterTs) + 1
						if (offset <= 0) return []
						const observations = [...ownedTask.taskState.toolDiagnostics.snapshot(diagnosticSince), ...ownedTask.taskState.explorationTrace.snapshot(diagnosticSince)].sort((a, b) => a.ts - b.ts).slice(-24)
						const prose = diagnosticMessages(all.slice(offset)).slice(-(32 - observations.length))
						return [...prose, ...observations].sort((a, b) => a.ts - b.ts)
					},
					getApproval: () => pending()?.approval,
					decideApproval: (id, decision) => {
						const current = pending()
						if (!current || !current.approval.canApprove || current.approval.id !== id) return false
						const accepted = ownedTask.approvalGate.resolvePending(current.ts, current.approval.type, current.gateId,
							{ response: decision === "approve" ? "yesButtonClicked" : "noButtonClicked" })
						if (accepted) Logger.info("[Skycode External Access] command decision", { sessionId, approvalId: id, decision })
						return accepted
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
						const gateId = ownedTask.approvalGate.pendingId(previousTs, "completion_result")
						if (!gateId || !ownedTask.approvalGate.resolvePending(previousTs, "completion_result", gateId, { response: "messageResponse", text: nextPrompt })) return undefined
						return makeHandle(previousTs, nextSignal)
					},
					cancel: () => controller.stopExternalTask(sessionId, ownedTask),
					isOwned: owned,
					close: async () => {
						if (!ready() || receipt === undefined) throw new Error("External session is no longer completed")
						await controller.stopExternalTask(sessionId, ownedTask, receipt)
					},
				}
			}
			return makeHandle()
		} catch (error) {
			if (task) await controller.stopExternalTask(sessionId, task)
			throw error
		}
	}
}
