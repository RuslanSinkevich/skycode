import { DeleteAllTaskHistoryCount } from "@shared/proto/skycode/task"
import fs from "fs/promises"
import path from "path"
import { HostProvider } from "@/hosts/host-provider"
import { getPendingChangesStorage } from "@core/diff-v2/storage/PendingChangesStorage"
import { ShowMessageRequest, ShowMessageType } from "@/shared/proto/host/window"
import { Logger } from "@/shared/services/Logger"
import { t } from "@/i18n/backend-i18n"
import { fileExistsAtPath } from "../../../utils/fs"
import { Controller } from ".."

/**
 * Deletes all task history, with an option to preserve favorites
 * @param controller The controller instance
 * @param request Request with option to preserve favorites
 * @returns Results with count of deleted tasks
 */
export async function deleteAllTaskHistory(controller: Controller): Promise<DeleteAllTaskHistoryCount> {
	try {
		if (controller.hasActiveWork()) {
			await HostProvider.window.showMessage({ type: ShowMessageType.WARNING, message: t("history.deleteBusy") })
			return DeleteAllTaskHistoryCount.create({ tasksDeleted: 0 })
		}

		const userChoice = (
			await HostProvider.window.showMessage(
				ShowMessageRequest.create({
					type: ShowMessageType.WARNING,
					message: t("history.deletePrompt"),
					options: {
						modal: true,
						items: [t("history.deleteExceptFavorites"), t("history.deleteAll")],
					},
				}),
			)
		).selectedOption

		// No state or tabs are changed until the user explicitly confirms.
		const deleteAll = t("history.deleteAll")
		const deleteExceptFavorites = t("history.deleteExceptFavorites")
		if (userChoice !== deleteAll && userChoice !== deleteExceptFavorites) {
			return DeleteAllTaskHistoryCount.create({ tasksDeleted: 0 })
		}
		let preserveFavorites = userChoice === deleteExceptFavorites
		if (preserveFavorites && !controller.stateManager.getGlobalStateKey("taskHistory").some((task) => task.isFavorited)) {
			const answer = (
				await HostProvider.window.showMessage({
					type: ShowMessageType.WARNING,
					message: t("history.noFavorites"),
					options: { modal: true, items: [t("history.deleteAllTasks")] },
				})
			).selectedOption
			if (answer !== t("history.deleteAllTasks")) {
				return DeleteAllTaskHistoryCount.create({ tasksDeleted: 0 })
			}
			preserveFavorites = false
		}

		// Re-read state after the dialog and protect work that started while it was open.
		if (controller.hasActiveWork()) {
			await HostProvider.window.showMessage({ type: ShowMessageType.WARNING, message: t("history.deleteBusy") })
			return DeleteAllTaskHistoryCount.create({ tasksDeleted: 0 })
		}
		const taskHistory = controller.stateManager.getGlobalStateKey("taskHistory")
		const totalTasks = taskHistory.length
		const favoritedTasks = preserveFavorites ? taskHistory.filter((task) => task.isFavorited === true) : []
		const preservedIds = new Set(favoritedTasks.map((task) => task.id))
		if (
			getPendingChangesStorage()
				.getAll()
				.some((change) => change.taskId && !preservedIds.has(change.taskId))
		) {
			await HostProvider.window.showMessage({ type: ShowMessageType.WARNING, message: t("history.deletePendingChanges") })
			return DeleteAllTaskHistoryCount.create({ tasksDeleted: 0 })
		}

		// Close only tabs whose histories will be deleted; keep the empty chat and favorites.
		for (const tab of controller.getTabs(taskHistory)) {
			if (tab.taskId && !preservedIds.has(tab.taskId)) {
				await controller.closeSession(tab.id)
			}
		}

		if (preserveFavorites) {
			controller.stateManager.setGlobalState("taskHistory", favoritedTasks)
			await cleanupTaskFiles([...preservedIds])
			await controller.postStateToWebview()
			return DeleteAllTaskHistoryCount.create({ tasksDeleted: totalTasks - favoritedTasks.length })
		}

		// Delete everything (not preserving favorites)
		controller.stateManager.setGlobalState("taskHistory", [])

		try {
			// Remove all contents of tasks directory
			const taskDirPath = path.join(HostProvider.get().globalStorageFsPath, "tasks")
			if (await fileExistsAtPath(taskDirPath)) {
				await fs.rm(taskDirPath, { recursive: true, force: true })
			}

			// Remove checkpoints directory contents
			const checkpointsDirPath = path.join(HostProvider.get().globalStorageFsPath, "checkpoints")
			if (await fileExistsAtPath(checkpointsDirPath)) {
				await fs.rm(checkpointsDirPath, { recursive: true, force: true })
			}
		} catch (error) {
			HostProvider.window.showMessage({
				type: ShowMessageType.ERROR,
				message: t("history.deleteError", { error: error instanceof Error ? error.message : String(error) }),
			})
		}

		// Update webview
		try {
			await controller.postStateToWebview()
		} catch (webviewErr) {
			Logger.error("Error posting to webview:", webviewErr)
		}

		return DeleteAllTaskHistoryCount.create({
			tasksDeleted: totalTasks,
		})
	} catch (error) {
		Logger.error("Error in deleteAllTaskHistory:", error)
		throw error
	}
}

/**
 * Helper function to cleanup task files while preserving specified tasks
 */
async function cleanupTaskFiles(preserveTaskIds: string[]) {
	const taskDirPath = path.join(HostProvider.get().globalStorageFsPath, "tasks")

	try {
		if (await fileExistsAtPath(taskDirPath)) {
			const taskDirs = await fs.readdir(taskDirPath)
			Logger.debug(`[cleanupTaskFiles] Found ${taskDirs.length} task directories`)

			// Delete only non-preserved task directories
			for (const dir of taskDirs) {
				if (!preserveTaskIds.includes(dir)) {
					// Task dir path is not workspace specific
					await fs.rm(path.join(taskDirPath, dir), {
						recursive: true,
						force: true,
					})
				}
			}
		}
	} catch (error) {
		Logger.error("Error cleaning up task files:", error)
	}

	return true
}
