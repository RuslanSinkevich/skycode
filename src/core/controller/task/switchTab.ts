import { Empty, StringRequest } from "@shared/proto/skycode/common"
import { Controller } from ".."

/**
 * [SKYCODE] Makes the tab (session) with the given id active
 */
export async function switchTab(controller: Controller, request: StringRequest): Promise<Empty> {
	if (!controller.sessionManager.get(request.value)) throw new Error("Session closed")
	await controller.switchSession(request.value)
	if (!controller.sessionManager.get(request.value)) throw new Error("Session closed")
	return Empty.create()
}
