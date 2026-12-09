import type { TabInfo } from "@shared/ExtensionMessage"

interface BackgroundCommandState {
	backgroundCommandRunning?: boolean
	backgroundCommandTaskId?: string
	currentSessionId?: string
	tabs: readonly Pick<TabInfo, "id" | "taskId">[]
}

/** Command ownership is a task identity, not a controller-wide busy flag. */
export function hasBackgroundCommandForSession(state: BackgroundCommandState): boolean {
	if (!state.backgroundCommandRunning || !state.backgroundCommandTaskId || !state.currentSessionId) return false
	return state.tabs.some((tab) => tab.id === state.currentSessionId && tab.taskId === state.backgroundCommandTaskId)
}
