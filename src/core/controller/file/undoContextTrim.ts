import { ensureTaskDirectoryExists } from "@core/storage/disk"
import { parseContextTrimSayPayload } from "@shared/contextTrim"
import { Empty, Int64Request } from "@shared/proto/skycode/common"
import { Logger } from "@/shared/services/Logger"
import { Controller } from ".."

/**
 * [SKYCODE] «Вернуть» в служебной строке подрезки контекста. Ищет сообщение say("context_trim")
 * с этим ts во всех вкладках, снимает пачку подрезок (блоки снова уходят модели и больше не
 * подрезаются) и помечает строку, чтобы после перезагрузки кнопка не появлялась снова.
 */
export async function undoContextTrim(controller: Controller, request: Int64Request): Promise<Empty> {
	const ts = Number(request.value)
	for (const session of controller.sessionManager.getAll()) {
		const task = session.task
		if (!task) {
			continue
		}
		const messages = task.messageStateHandler.getSkycodeMessages()
		const index = messages.findIndex((m) => m.ts === ts && m.type === "say" && m.say === "context_trim")
		if (index === -1) {
			continue
		}
		const payload = parseContextTrimSayPayload(messages[index].text)
		if (!payload || payload.undone) {
			return Empty.create()
		}
		try {
			const restored = await task.contextManager.undoTrimBatch(payload.batch, await ensureTaskDirectoryExists(task.taskId))
			Logger.log(`[ContextTrim] restored ${restored} blocks of batch ${payload.batch}`)
		} catch (error) {
			Logger.error("[ContextTrim] restore failed", error)
			return Empty.create()
		}
		await task.messageStateHandler.updateSkycodeMessage(index, { text: JSON.stringify({ ...payload, undone: true }) })
		await controller.postStateToWebview()
		return Empty.create()
	}
	return Empty.create()
}
