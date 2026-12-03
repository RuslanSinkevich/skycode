import { Empty, EmptyRequest } from "@shared/proto/skycode/common"
import { Controller } from ".."

/**
 * Cancel the currently running task
 * @param controller The controller instance
 * @param _request The empty request
 * @returns Empty response
 */
export async function cancelTask(controller: Controller, _request: EmptyRequest): Promise<Empty> {
	const task = _request.sessionId ? controller.sessionManager.get(_request.sessionId)?.task : controller.activeTask
	if (task) await controller.cancelTask(task.taskId)
	return Empty.create()
}
