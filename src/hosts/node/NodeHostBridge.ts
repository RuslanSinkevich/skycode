import type { HostBridgeClientProvider } from "../host-provider-types"
import { Logger } from "@/shared/services/Logger"
import { ExtensionRegistryInfo } from "@/registry"

async function unsupported(): Promise<never> {
	throw new Error("This operation requires an editor host")
}

export function createNodeHostBridge(root: string): HostBridgeClientProvider {
	return {
		diagnosticsSource: "unavailable",
		workspaceClient: {
			getWorkspacePaths: async () => ({ paths: [root] }),
			saveOpenDocumentIfDirty: async () => ({ wasSaved: false }),
			// Legacy diff comparison expects an array; read_diagnostics checks diagnosticsSource first.
			getDiagnostics: async () => ({ fileDiagnostics: [] }),
			openProblemsPanel: unsupported,
			openInFileExplorerPanel: unsupported,
			openSkycodeSidebarPanel: async () => ({}),
			openTerminalPanel: unsupported,
			executeCommandInTerminal: async () => ({ success: false }),
			openFolder: async () => ({ success: false }),
		},
		envClient: {
			clipboardWriteText: unsupported,
			clipboardReadText: unsupported,
			getHostVersion: async () => ({ platform: "node", version: ExtensionRegistryInfo.version }),
			getIdeRedirectUri: unsupported,
			shutdown: unsupported,
		},
		windowClient: {
			showTextDocument: unsupported,
			showOpenDialogue: async () => ({ paths: [] }),
			showMessage: async (request) => {
				Logger.info(request.message)
				return {}
			},
			showInputBox: async () => ({}),
			showSaveDialog: async () => ({}),
			openFile: unsupported,
			openSettings: unsupported,
			getOpenTabs: async () => ({ paths: [] }),
			getVisibleTabs: async () => ({ paths: [] }),
			getActiveEditor: async () => ({}),
		},
		diffClient: {
			openDiff: unsupported,
			getDocumentText: unsupported,
			replaceText: unsupported,
			scrollDiff: unsupported,
			truncateDocument: unsupported,
			saveDocument: unsupported,
			closeAllDiffs: async () => ({}),
			openMultiFileDiff: unsupported,
		},
	}
}
