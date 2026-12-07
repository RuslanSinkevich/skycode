import { realpath, stat } from "node:fs/promises"
import path from "node:path"
import { createHash } from "node:crypto"
import os from "node:os"
import { Controller } from "@/core/controller"
import { StateManager } from "@/core/storage/StateManager"
import { initDiffSystem, disposeDiffSystem } from "@/core/diff-v2/DiffSystem"
import { HostProvider } from "@/hosts/host-provider"
import { registerHostSettings } from "@/hosts/host-settings"
import { createNodeHostBridge } from "@/hosts/node/NodeHostBridge"
import { NodeCommentReviewController } from "@/hosts/node/NodeCommentReviewController"
import { resolveNodeBinary } from "@/hosts/node/NodeBinaryResolver"
import { openNodeStateStorage } from "@/hosts/node/NodeStateStorage"
import { FileEditProvider } from "@/integrations/editor/FileEditProvider"
import { StandaloneTerminalManager } from "@/integrations/terminal/standalone/StandaloneTerminalManager"
import { openAiCodexOAuthManager } from "@/integrations/openai-codex/oauth"
import { initializeDistinctId } from "@/services/logging/distinctId"
import { openEngineJournal } from "./EngineJournal"
import { Logger } from "@/shared/services/Logger"
import "@/utils/path"

export interface StandaloneOptions {
	workspace: string
	dataDirectory?: string
	extensionDirectory: string
	ripgrepPath?: string
	memoryOnly?: boolean
	log?: (message: string) => void
}

export async function startStandaloneEngine(options: StandaloneOptions) {
	if (HostProvider.isInitialized()) throw new Error("An engine is already initialized in this process")
	const workspace = await realpath(options.workspace)
	if (!(await stat(workspace)).isDirectory()) throw new Error("Workspace must be a directory")
	const identity = process.platform === "win32" ? workspace.toLowerCase() : workspace
	const directory = path.resolve(options.dataDirectory ?? path.join(os.homedir(), ".skycode", "engine", createHash("sha256").update(identity).digest("hex")))
	const storage = await openNodeStateStorage(directory, { memoryOnly: options.memoryOnly })
	const log = options.log ?? ((message: string) => process.stderr.write(message + "\n"))
	const comments = new NodeCommentReviewController()
	let journal: Awaited<ReturnType<typeof openEngineJournal>> | undefined
	let controller: Controller | undefined
	let closed = false
	try {
		journal = await openEngineJournal(directory)
		HostProvider.initialize(
			() => { throw new Error("No embedded webview in standalone mode") },
			() => new FileEditProvider(),
			() => comments,
			() => new StandaloneTerminalManager(),
			createNodeHostBridge(workspace),
			log,
			async () => { throw new Error("Editor redirect is not available in standalone mode") },
			async (name) => resolveNodeBinary(name, options.extensionDirectory, options.ripgrepPath),
			path.resolve(options.extensionDirectory),
			directory,
		)
		Logger.setOutput(log)
		registerHostSettings({
			getConfiguration: (section) => ({
				get<T>(key: string, fallback?: T): T { return storage.context.globalState.get(section + "." + key, fallback) as T },
			}),
			isWindowFocused: () => false,
			updateConfiguration: (section, key, value) => storage.context.globalState.update(section + "." + key, value),
		})
		await StateManager.initialize(storage.context)
		openAiCodexOAuthManager.initialize(storage.context)
		await initializeDistinctId(storage.context, undefined, { localOnly: true })
		await initDiffSystem(storage.context)
		controller = new Controller(storage.context)
		const instance = controller
		return {
			workspace,
			controller: instance,
			async close() {
				if (closed) return
				closed = true
				try { await instance.dispose() }
				finally {
					try { disposeDiffSystem(); await StateManager.shutdown() }
					finally { comments.dispose(); HostProvider.reset(); try { await journal?.close("stop") } finally { await storage.close() } }
				}
			},
		}
	} catch (error) {
		try { await controller?.dispose(); disposeDiffSystem(); await StateManager.shutdown() }
		finally { comments.dispose(); HostProvider.reset(); try { await journal?.close("failed") } finally { await storage.close() } }
		throw error
	}
}
