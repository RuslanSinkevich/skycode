import { Empty } from "@shared/proto/skycode/common"
import { AskResponseRequest } from "@shared/proto/skycode/task"
import { Logger } from "@/shared/services/Logger"
import { SkycodeAskResponse } from "../../../shared/WebviewMessage"
import { Controller } from ".."

const lastDelivery = new WeakMap<object, { id: string; ack: Promise<void> }>()

/**
 * @deprecated Use SessionService.respondToApproval instead.
 * This handler is kept for backward compatibility during migration.
 * New code should use SessionServiceClient.respondToApproval with approval_id.
 *
 * Handles a response from the webview for a previous ask operation
 *
 * @param controller The controller instance
 * @param request The request containing response type, optional text and optional images
 * @returns Empty response
 */
export async function askResponse(controller: Controller, request: AskResponseRequest): Promise<Empty> {
	try {
		const task = request.sessionId ? controller.sessionManager.get(request.sessionId)?.task : controller.activeTask
		if (!task) {
			// [SKYCODE] Ошибка, а не тихий успех: очередь сообщений по ней возвращает сообщение, а не теряет его
			Logger.warn("askResponse: No active task to receive response")
			throw new Error("No active task to receive the response")
		}

		const previous = lastDelivery.get(task)
		if (request.messageId && previous?.id === request.messageId) {
			await previous.ack
			return Empty.create()
		}

		// Map the string responseType to the SkycodeAskResponse enum
		let responseType: SkycodeAskResponse
		switch (request.responseType) {
			case "yesButtonClicked":
				responseType = "yesButtonClicked"
				break
			case "noButtonClicked":
				responseType = "noButtonClicked"
				break
			case "messageResponse":
				responseType = "messageResponse"
				break
			default:
				Logger.warn(`askResponse: Unknown response type: ${request.responseType}`)
				return Empty.create()
		}

		// Call the task's handler for webview responses
		// Pass approvalId if present (for ApprovalGate routing)
		if (request.sessionId) {
			const ask = task.messageStateHandler.getSkycodeMessages().at(-1)
			if (ask?.type !== "ask" || ask.partial || String(ask.ts) !== request.approvalId) {
				throw new Error("The question is no longer pending in this session")
			}
		}
		const ack = task.handleWebviewAskResponse(
			responseType,
			request.text,
			request.images,
			request.files,
			request.approvalId,
		)
		if (request.messageId) lastDelivery.set(task, { id: request.messageId, ack })
		await ack

		return Empty.create()
	} catch (error) {
		Logger.error("Error in askResponse handler:", error)
		throw error
	}
}
