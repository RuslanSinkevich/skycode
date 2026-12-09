import { Empty, EmptyRequest } from "@shared/proto/skycode/common"
import { Controller } from ".."

export async function cancelBackgroundCommand(controller: Controller, request: EmptyRequest): Promise<Empty> {
	await controller.cancelBackgroundCommand(request.sessionId)
	return Empty.create()
}
