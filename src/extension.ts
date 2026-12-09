// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below

import assert from "node:assert"
import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { ExternalAccessServer } from "./services/external-access/ExternalAccessServer"
import { registerEngineBrowserAccess } from "./hosts/vscode/EngineBrowserAccess"
import { createVscodeExternalAgent } from "./services/external-access/VscodeExternalAgent"
import { buildApiHandler, registerVsCodeLmProvider } from "./core/api"
import { VsCodeLmHandler } from "./core/api/providers/vscode-lm"
// Legacy: import { NativeDiffManager } from "./core/diff/NativeDiffManager"
import { initDiffSystem } from "./core/diff-v2"
import { VscodeDiffHost } from "./hosts/vscode/VscodeDiffHost"
import { getPendingChangesStorage } from "./core/diff-v2/storage/PendingChangesStorage"
import { DIFF_VIEW_URI_SCHEME } from "@hosts/vscode/VscodeDiffViewProvider"
import * as vscode from "vscode"
import { Logger } from "@/shared/services/Logger"
import { cleanupOrphanedTempFiles } from "@core/storage/disk"
import { sendAccountButtonClickedEvent } from "./core/controller/ui/subscribeToAccountButtonClicked"
import { sendChatButtonClickedEvent } from "./core/controller/ui/subscribeToChatButtonClicked"
import { sendSettingsButtonClickedEvent } from "./core/controller/ui/subscribeToSettingsButtonClicked"
import { WebviewProvider } from "./core/webview"
import { createSkycodeAPI } from "./exports"
import "./utils/path" // necessary to have access to String.prototype.toPosix

import path from "node:path"
import type { ExtensionContext } from "vscode"
import { HostProvider } from "@/hosts/host-provider"
import { registerHostSettings } from "@/hosts/host-settings"
import { getLatestTerminalOutput } from "@/hosts/vscode/terminal/get-latest-output"
import { openVisualPanel } from "@/hosts/vscode/visualPanel"
import { registerVsCodeModelList } from "@/core/controller/models/getVsCodeLmModels"
import { vscodeHostBridgeClient } from "@/hosts/vscode/hostbridge/client/host-grpc-client"
import { readTextFromClipboard, writeTextToClipboard } from "@/utils/env"
import { initialize, tearDown } from "./common"
import { setNotificationAppId, setNotificationIconPath } from "@integrations/notifications"
import { addToSkycode } from "./core/controller/commands/addToSkycode"
import { explainWithSkycode } from "./core/controller/commands/explainWithSkycode"
import { fixWithSkycode } from "./core/controller/commands/fixWithSkycode"
import { improveWithSkycode } from "./core/controller/commands/improveWithSkycode"
import { sendAddToInputEvent } from "./core/controller/ui/subscribeToAddToInput"
import { sendShowWebviewEvent } from "./core/controller/ui/subscribeToShowWebview"
import { HookDiscoveryCache } from "./core/hooks/HookDiscoveryCache"
import { HookProcessRegistry } from "./core/hooks/HookProcessRegistry"
import { workspaceResolver } from "./core/workspace"
import { findMatchingNotebookCell, getContextForCommand, showWebview } from "./hosts/vscode/commandUtils"
import { migrateLegacyStorage } from "./hosts/vscode/migrateLegacyStorage"
import { abortCommitGeneration, generateCommitMsg } from "./hosts/vscode/commit-message-generator"
import { executeInlineEdit } from "./core/inline-edit/InlineEditController"
import { StateManager } from "./core/storage/StateManager"
import {
	disposeVscodeCommentReviewController,
	getVscodeCommentReviewController,
} from "./hosts/vscode/review/VscodeCommentReviewController"
import { VscodeTerminalManager } from "./hosts/vscode/terminal/VscodeTerminalManager"
import { VscodeDiffViewProvider } from "./hosts/vscode/VscodeDiffViewProvider"
import { vscodeTaskEditorHost } from "./hosts/vscode/VscodeTaskEditorHost"
import { VscodeWebviewProvider } from "./hosts/vscode/VscodeWebviewProvider"
import { ExtensionRegistryInfo } from "./registry"
import { SkycodeTempManager } from "./services/temp"
import { SharedUriHandler } from "./services/uri/SharedUriHandler"
import { AuthHandler } from "./hosts/vscode/AuthHandler"
import { ShowMessageType } from "./shared/proto/host/window"
import { fileExistsAtPath } from "./utils/fs"
/*
Built using https://github.com/microsoft/vscode-webview-ui-toolkit

Inspired by
https://github.com/microsoft/vscode-webview-ui-toolkit-samples/tree/main/default/weather-webview
https://github.com/microsoft/vscode-webview-ui-toolkit-samples/tree/main/frameworks/hello-world-react-cra

*/

// This method is called when your extension is activated
// Your extension is activated the very first time the command is executed
export async function activate(context: vscode.ExtensionContext) {
	registerHostSettings({
		getConfiguration: (section) => vscode.workspace.getConfiguration(section),
		isWindowFocused: () => vscode.window.state.focused,
		getLatestTerminalOutput,
		openVisual: openVisualPanel,
		updateConfiguration: (section, key, value) => vscode.workspace.getConfiguration(section).update(key, value, vscode.ConfigurationTarget.Global),
		withProgress: (title, task) => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: false }, task),
	})
	registerVsCodeModelList(() => vscode.lm.selectChatModels({}))
	registerVsCodeLmProvider((options) => new VsCodeLmHandler(options))
	migrateLegacyStorage(context.globalStorageUri.fsPath, context.extension.id)
	setupHostProvider(context)
	setNotificationIconPath(path.join(context.extensionPath, "assets", "icons", "icon.png"))

	// Set Windows AppId for toast notifications with icon support.
	// Toast images only work with a registered AppUserModelId.
	// In production builds, Electron registers win32AppUserModelId from product.json.
	// In dev mode, the app runs under VS Code's registered AppId.
	if (process.platform === "win32") {
		const productJsonPath = path.join(vscode.env.appRoot, "product.json")
		try {
			const productJson = JSON.parse(require("fs").readFileSync(productJsonPath, "utf-8"))
			const appId = productJson.win32AppUserModelId
			// "Microsoft.CodeOSS" is not registered by Windows — use VS Code's AppId as fallback
			if (appId && appId !== "Microsoft.CodeOSS") {
				setNotificationAppId(appId)
			} else {
				setNotificationAppId("Microsoft.VisualStudioCode")
			}
		} catch {
			setNotificationAppId("Microsoft.VisualStudioCode")
		}
	}

	// Initialize hook discovery cache for performance optimization
	HookDiscoveryCache.getInstance().initialize(
		context as any, // Adapt VSCode ExtensionContext to generic interface
		(dir: string) => {
			try {
				const pattern = new vscode.RelativePattern(dir, "*")
				const watcher = vscode.workspace.createFileSystemWatcher(pattern)
				// Adapt VSCode FileSystemWatcher to generic interface
				return {
					onDidCreate: (listener: () => void) => watcher.onDidCreate(listener),
					onDidChange: (listener: () => void) => watcher.onDidChange(listener),
					onDidDelete: (listener: () => void) => watcher.onDidDelete(listener),
					dispose: () => watcher.dispose(),
				}
			} catch {
				return null
			}
		},
		(callback: () => void) => {
			// Adapt VSCode Disposable to generic interface
			return vscode.workspace.onDidChangeWorkspaceFolders(callback)
		},
	)

	// [SKYCODE-SKYCODE] Legacy NativeDiffManager - ОТКЛЮЧЕН
	// Используем только DiffSystem V2 (стандартные декорации + окно сравнения, без proposed API)

	const webview = (await initialize(context)) as VscodeWebviewProvider

	const externalAccess = new ExternalAccessServer({
		workspace: () => (vscode.workspace.workspaceFolders ?? []).map((folder) => ({
			name: folder.name,
			path: folder.uri.fsPath,
		})),
	})
	let externalAccessRevision = 0
	type AccessMode = "confirm" | "trusted" | "metadata" | "analysis" | "full"
	type AccessPreference = { root: string; mode: AccessMode; port: number; autoConnect: boolean }
	const preferenceKey = "skycode.externalAccess.preference.v1"
	const rootKey = (root: string) => process.platform === "win32" ? path.resolve(root).toLowerCase() : path.resolve(root)
	const currentRoot = () => {
		const folders = vscode.workspace.workspaceFolders
		return folders?.length === 1 && folders[0].uri.scheme === "file" ? folders[0].uri.fsPath : undefined
	}
	const preference = () => {
		const value = context.workspaceState.get<AccessPreference>(preferenceKey)
		const root = currentRoot()
		if (!value || !root || value.root !== rootKey(root) ||
			!["confirm", "trusted", "metadata", "analysis", "full"].includes(value.mode) ||
			!Number.isInteger(value.port) || value.port < 0 || value.port > 65535) return undefined
		return value
	}
	const accessMode = (mode: string): AccessMode => mode === "Enable full access" ? "full" : mode === "Enable trusted agent" ? "trusted" : mode === "Enable agent" ? "confirm" : mode === "Enable analysis" ? "analysis" : "metadata"
	let starting = false
	const embeddedApprovalKey = "skycode.engine.requireLaunchApproval.v1"
	const engineBrowserAccess = registerEngineBrowserAccess(context, webview.controller, () => starting || externalAccess.status().running || externalAccess.status().busy, {
		read: (key) => {
			const root = currentRoot()
			const saved = context.workspaceState.get<{ root: string; required: boolean }>(key ? embeddedApprovalKey + "." + key : embeddedApprovalKey)
			return root && saved?.root === rootKey(root) ? saved.required : undefined
		},
		write: (required, key) => {
			const root = currentRoot()
			if (!root || !vscode.workspace.isTrusted) return Promise.resolve()
			return context.workspaceState.update(key ? embeddedApprovalKey + "." + key : embeddedApprovalKey, { root: rootKey(root), required })
		},
	})
	let connection: { port: number; token: string; mode: string; paired?: boolean } | undefined
	const publishConnection = async (root: string, current: NonNullable<typeof connection>, valid: () => boolean) => {
		// Public Skycode discovery contract, independent of any external client.
		const base = path.join(homedir(), ".skycode")
		const accessDir = path.join(base, "external-access")
		const directory = path.join(accessDir, "v1")
		const ensureDirectory = async (directoryPath: string) => {
			await mkdir(directoryPath, { recursive: true, mode: 0o700 })
			const info = await lstat(directoryPath)
			if (!info.isDirectory() || info.isSymbolicLink() || rootKey(await realpath(directoryPath)) !== rootKey(directoryPath)) {
				throw new Error("Invalid pairing directory")
			}
		}
		await ensureDirectory(base)
		await ensureDirectory(accessDir)
		await ensureDirectory(directory)
		const info = await lstat(directory)
		if (process.platform !== "win32" && ((info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid()))) {
			throw new Error("Pairing directory is not private")
		}
		if (rootKey(await realpath(root)) !== rootKey(root)) throw new Error("Linked workspace is not supported")
		const file = path.join(directory, createHash("sha256").update(rootKey(root)).digest("hex") + ".json")
		const temp = path.join(directory, ".pairing-" + randomUUID() + ".tmp")
		try {
			await writeFile(temp, JSON.stringify({ url: "http://127.0.0.1:" + current.port, token: current.token }), { mode: 0o600, flag: "wx" })
			if (!valid()) throw new Error("External access stopped")
			await rename(temp, file)
		} finally {
			await rm(temp, { force: true }).catch(() => {})
		}
	}
	const externalStatus = () => {
		const status = externalAccess.status()
		const saved = preference()
		return { ...status, starting, embeddedAccess: engineBrowserAccess.status(), mode: status.running ? connection?.mode : undefined,
			activeMode: status.running && connection ? accessMode(connection.mode) : undefined,
			preferredMode: saved?.mode ?? "trusted", preferredPort: saved?.port ?? 0,
			autoConnect: saved?.autoConnect === true,
			pairingPublished: status.running && connection?.paired === true,
			trusted: status.running && connection?.mode === "Enable trusted agent",
			delegated: status.running && connection?.mode === "Enable full access" }
	}
	let lastAccessState = ""
	const updateExternalIcon = () => {
		const state = externalStatus()
		const icon = state.busy || state.embeddedAccess.busy ? "busy" : state.running || state.embeddedAccess.state === "mcp" || state.embeddedAccess.state === "browser" ? "on" : "off"
		if (lastAccessState !== icon) {
			lastAccessState = icon
			void vscode.commands.executeCommand("setContext", "skycode.externalAccess.state", icon)
		}
	}
	updateExternalIcon()
	const accessTimer = setInterval(updateExternalIcon, 1000)
	const stopExternalAccess = () => {
		externalAccessRevision++
		connection = undefined
		externalAccess.dispose()
		updateExternalIcon()
	}
	const openExternalSettings = async () => {
		await webview.getWebview()?.webview.postMessage({ type: "externalAccessOpenSettings" })
	}
	const copyExternalConnection = async () => {
		const current = connection
		if (!current || !externalAccess.isRunning(current.token)) return
		await vscode.env.clipboard.writeText(JSON.stringify({ url: "http://127.0.0.1:" + current.port, token: current.token }))
		void vscode.window.showInformationMessage("Skycode: connection details copied. Keep the token private.")
	}
	const saveExternalConnection = async () => {
		const current = connection
		if (!current || !externalAccess.isRunning(current.token)) return
		try {
			const folder = vscode.workspace.workspaceFolders?.[0]
			const suggested = (folder?.name ?? "skycode").toLowerCase().replace(/[^a-z0-9-]/g, "-")
			// Manual export is client-independent and requires an explicit local destination.
			const file = await vscode.window.showSaveDialog({
				defaultUri: vscode.Uri.file(path.join(homedir(), suggested + "-skycode-connection.json")),
				filters: { JSON: ["json"] },
				saveLabel: "Save private connection file",
			})
			if (!file || file.scheme !== "file" || !externalAccess.isRunning(current.token) || connection !== current) return
			const temp = path.join(path.dirname(file.fsPath), ".skycode-pairing-" + randomUUID() + ".tmp")
			try {
				await writeFile(temp, JSON.stringify({ url: "http://127.0.0.1:" + current.port, token: current.token }), { mode: 0o600, flag: "wx" })
				if (!externalAccess.isRunning(current.token) || connection !== current) return
				await rename(temp, file.fsPath)
				void vscode.window.showInformationMessage("Skycode: private connection file saved.")
			} finally { await rm(temp, { force: true }).catch(() => {}) }
		} catch {
			void vscode.window.showErrorMessage("Skycode: could not save the connection file.")
		}
	}
	const startExternalAccess = async (requestedMode?: string, requestedPort?: number, requestedAutoConnect = false, automatic = false) => {
			if (starting || engineBrowserAccess.isBusy() || externalAccess.status().running || externalAccess.status().busy) return
			if (automatic) {
				const saved = preference()
				if (!saved?.autoConnect || (saved.mode !== "trusted" && saved.mode !== "confirm") ||
					saved.mode !== requestedMode || saved.port !== requestedPort) return
			}
			if (!vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.length) {
				void vscode.window.showWarningMessage("Skycode: external access requires a trusted workspace.")
				return
			}
			const revision = externalAccessRevision
			starting = true
			try {
				const config = StateManager.get().getApiConfiguration()
				const provider = config.planModeApiProvider
				const supported = new Set(["openai", "openai-native", "ollama", "lmstudio", "litellm", "gigachat", "yandexgpt", "anthropic", "openrouter", "gemini", "deepseek", "qwen"])
				const allowAnalysis = !!provider && supported.has(provider)
				const agentRoot = currentRoot()
				const modes = ["Metadata only", ...(allowAnalysis ? ["Enable analysis"] : []), ...(agentRoot ? ["Enable agent", "Enable trusted agent", "Enable full access"] : [])]
				const requested = requestedMode === "confirm" ? "Enable agent" : requestedMode === "trusted" ? "Enable trusted agent" : requestedMode === "full" ? "Enable full access" : requestedMode === "analysis" ? "Enable analysis" : requestedMode === "metadata" ? "Metadata only" : undefined
				const autoConnect = requestedAutoConnect === true && !!agentRoot && (requestedMode === "trusted" || requestedMode === "confirm")
				const detail = "Workspace: " + (agentRoot ?? "multiple folders") + "\nAnalysis uses caller text only. Agent modes use the normal model, tools, hooks and auto-approval settings; they are not a sandbox. Trusted agent permits external tasks without confirming each prompt until disconnect or workspace change. Tool approvals still follow local settings. Full access delegates individual terminal command confirmations to the paired client; commands run with your OS permissions. Other approval types remain local. The client can see pending command text. This is not YOLO and not a sandbox." +
					(agentRoot ? "\n\nA fresh local access token will be published in Skycode’s private discovery directory for this workspace. Only enable this if you trust local clients and other processes running as your OS user." : "") +
					(autoConnect ? "\n\nYou also authorize this mode to start automatically whenever this trusted workspace is reopened. Disconnect disables automatic startup." : "")
				if (requestedMode !== undefined && (!requested || !modes.includes(requested))) return
				const mode = requested
					? automatic || (await vscode.window.showWarningMessage(requested + "?", { modal: true, detail }, "Enable")) === "Enable" ? requested : undefined
					: await vscode.window.showWarningMessage("Choose Skycode external access permissions.", { modal: true, detail }, ...modes)
				const port = requestedPort ?? 0
				if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port")
				if (!mode || revision !== externalAccessRevision) return
				if (!vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.length) return
				const createRunner = mode === "Enable analysis" && allowAnalysis ? () => {
					const api = buildApiHandler(config, "plan")
					return {
						model: api.getModel().id,
						async *stream(prompt: string) {
							for await (const chunk of api.createMessage(
								"You are a read-only analysis assistant. Answer using only the text supplied by the caller. You have no tools.",
								[{ role: "user", content: prompt }],
								[],
							)) {
								if (chunk.type === "tool_calls") {
									api.abort()
									throw new Error("Unexpected tool call")
								}
								if (chunk.type === "text") yield chunk.text
							}
						},
						abort: () => api.abort(),
					}
				} : undefined
				const delegated = mode === "Enable full access"
				if (delegated && await vscode.window.showWarningMessage("Delegate terminal approvals to the paired client?", { modal: true, detail: "The paired client can approve exact pending commands in its own tasks. Commands execute with your OS permissions. Keep the pairing private. Disconnect to revoke access." }, "Delegate commands") !== "Delegate commands") return
				if (revision !== externalAccessRevision || !vscode.workspace.isTrusted) return
				const launchAgent = (mode === "Enable agent" || mode === "Enable trusted agent" || delegated) && agentRoot
					? createVscodeExternalAgent(webview.controller, agentRoot, {
						workspaceMatches: () => {
							const current = vscode.workspace.workspaceFolders
							return (
								revision === externalAccessRevision &&
								vscode.workspace.isTrusted &&
								current?.length === 1 &&
								path.resolve(current[0].uri.fsPath) === path.resolve(agentRoot)
							)
						},
						warn: (message) => {
							void vscode.window.showWarningMessage(message)
						},
						confirm: async (message, detail) =>
							(await vscode.window.showWarningMessage(message, { modal: true, detail }, "Start task")) === "Start task",
					}, mode === "Enable agent", delegated)
					: undefined
				if ((mode === "Enable agent" || mode === "Enable trusted agent" || delegated) && !launchAgent) return
				const started = await externalAccess.start(createRunner, launchAgent, mode === "Enable agent", port, delegated)
				if (revision !== externalAccessRevision || !externalAccess.isRunning(started.token)) return
				const current = { ...started, mode, paired: false }
				connection = current
				if (agentRoot) {
					try {
						await publishConnection(agentRoot, current, () => revision === externalAccessRevision && connection === current &&
							externalAccess.isRunning(started.token) && vscode.workspace.isTrusted && !!currentRoot() &&
							rootKey(currentRoot()!) === rootKey(agentRoot))
						if (revision !== externalAccessRevision || connection !== current || !externalAccess.isRunning(started.token)) return
						current.paired = true
						if (!automatic) {
							const saved: AccessPreference = { root: rootKey(agentRoot), mode: accessMode(mode), port, autoConnect }
							await context.workspaceState.update(preferenceKey, saved)
							if (revision !== externalAccessRevision || connection !== current || !externalAccess.isRunning(started.token)) {
								if (autoConnect) await context.workspaceState.update(preferenceKey, { ...saved, autoConnect: false })
								return
							}
						}
					} catch {
						if (revision === externalAccessRevision && connection === current) {
							stopExternalAccess()
							void vscode.window.showErrorMessage("Skycode: local API discovery failed. External access was stopped. Check the Skycode external-access directory.")
						}
						return
					}
				}
				updateExternalIcon()
				if (automatic) return
				void vscode.window.showInformationMessage(
					"Skycode external access enabled on 127.0.0.1:" + started.port + " (" + mode + ").",
					...(current.paired ? ["Stop"] : ["Copy connection details", "Save connection file", "Stop"]),
				).then(async (choice) => {
					if (revision !== externalAccessRevision || !externalAccess.isRunning(started.token)) return
					if (choice === "Copy connection details") await copyExternalConnection()
					else if (choice === "Save connection file") await saveExternalConnection()
					else if (choice === "Stop") await disconnectExternalAccess()
				})
			} catch {
				if (revision === externalAccessRevision) {
					void vscode.window.showErrorMessage("Skycode: external access could not start.")
				}
			} finally {
				starting = false
			}
	}
	const disconnectExternalAccess = async () => {
		stopExternalAccess()
		const saved = preference()
		if (saved?.autoConnect) await context.workspaceState.update(preferenceKey, { ...saved, autoConnect: false })
		void vscode.window.showInformationMessage("Skycode external access stopped.")
	}
	context.subscriptions.push(
		{ dispose: () => { clearInterval(accessTimer); stopExternalAccess() } },
		vscode.commands.registerCommand("skycode.externalAccess.status", externalStatus),
		vscode.commands.registerCommand("skycode.externalAccess.openSettings", openExternalSettings),
		vscode.commands.registerCommand("skycode.externalAccess.openSettingsOn", openExternalSettings),
		vscode.commands.registerCommand("skycode.externalAccess.openSettingsBusy", openExternalSettings),
		vscode.commands.registerCommand("skycode.externalAccess.copy", copyExternalConnection),
		vscode.commands.registerCommand("skycode.externalAccess.save", saveExternalConnection),
		vscode.commands.registerCommand("skycode.externalAccess.start", (mode?: string, port?: number, autoConnect?: boolean) => startExternalAccess(mode, port, autoConnect === true)),
		vscode.commands.registerCommand("skycode.externalAccess.stop", disconnectExternalAccess),
		vscode.workspace.onDidChangeWorkspaceFolders(stopExternalAccess),
	)
	const savedAccess = preference()
	if (engineBrowserAccess.status().autoConnect && vscode.workspace.isTrusted) {
		void engineBrowserAccess.autoStart()
	} else if (savedAccess?.autoConnect && vscode.workspace.isTrusted && (savedAccess.mode === "trusted" || savedAccess.mode === "confirm")) {
		void startExternalAccess(savedAccess.mode, savedAccess.port, true, true)
	}


	// [SKYCODE] Прогрев карты репозитория (tree-sitter, без эмбеддингов) в фоне: к первой
	// задаче обзор проекта уже готов, а повторные запуски берут его из кэша за секунды.
	const repoMapRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
	if (repoMapRoot) {
		const warmUp = setTimeout(() => {
			void import("./services/repo-map/RepoMap")
				.then(({ RepoMap }) => RepoMap.for(repoMapRoot).ensureFresh())
				.catch((error) => Logger.warn("[RepoMap] warm-up failed:", error))
		}, 5000)
		context.subscriptions.push({ dispose: () => clearTimeout(warmUp) })
	}

	// [SKYCODE-SKYCODE] Initialize Codebase Indexing System
	let indexingService: import("./core/indexing").IndexingService | null = null
	let searchEngine: import("./core/indexing").SearchEngine | null = null
	try {
		const { IndexingService, SearchEngine } = await import("./core/indexing")
		const workspaceFolders = vscode.workspace.workspaceFolders
		if (workspaceFolders && workspaceFolders.length > 0) {
			const workspaceRoot = workspaceFolders[0].uri.fsPath
			indexingService = new IndexingService(workspaceRoot, context.extensionPath, context)
			searchEngine = new SearchEngine(indexingService)

			// [SKYCODE-SKYCODE] Set the global search engine instance for tool handlers
			const { setSearchEngine } = await import("./core/indexing/searchEngineInstance")
			setSearchEngine(searchEngine)

			// Forward progress updates to webview
			// Uses in-memory cache (fast) instead of workspaceState (slow disk I/O)
			// [SKYCODE-PERF] Simplified: postStateToWebview already has built-in 300ms throttle,
			// so we only need to update the cache and call it. Terminal/phase-change events
			// get an additional 2s throttle to avoid overwhelming the extension host during
			// heavy indexing (hundreds of embedding batches).
			const { setIndexingProgress } = await import("./core/indexing/progressCache")
			let lastPostedPhase = ""
			let pendingPost: ReturnType<typeof setTimeout> | null = null
			const INDEXING_POST_INTERVAL = 2000

			context.subscriptions.push(
				indexingService.onProgressChanged((progress) => {
					// Write to fast in-memory cache (synchronous, no disk I/O)
					setIndexingProgress(progress)
					// Fire-and-forget disk persist for restarts (debounced by VS Code internally)
					context.workspaceState.update("skycode.indexingProgress", progress)

					const phaseChanged = (progress.phase ?? "") !== lastPostedPhase
					const isTerminal = progress.status === "complete" || progress.status === "error"

					if (phaseChanged || isTerminal) {
						// Phase changes and terminal events — post immediately
						lastPostedPhase = progress.phase ?? ""
						if (pendingPost) {
							clearTimeout(pendingPost)
							pendingPost = null
						}
						webview.controller.postStateToWebview()
					} else if (!pendingPost) {
						// Regular progress ticks — coalesce into one post per 2s
						pendingPost = setTimeout(() => {
							pendingPost = null
							webview.controller.postStateToWebview()
						}, INDEXING_POST_INTERVAL)
					}
				}),
			)

			// [SKYCODE-PERF] Ensure pendingPost timer is cleared on extension dispose,
			// otherwise it can fire after the controller is disposed.
			context.subscriptions.push({
				dispose: () => {
					if (pendingPost) {
						clearTimeout(pendingPost)
						pendingPost = null
					}
				},
			})

			// Initialize in background (non-blocking)
			indexingService.initialize().catch((err) => {
				Logger.warn("[Skycode] Indexing service failed to initialize:", err)
			})

			context.subscriptions.push(indexingService)
			Logger.log("[Skycode] Codebase Indexing System initialized")
		}
	} catch (error) {
		Logger.warn("[Skycode] Codebase Indexing System failed to load:", error)
	}

	// Clean up old temp files in background (non-blocking) and start periodic cleanup every 24 hours
	SkycodeTempManager.startPeriodicCleanup()

	Logger.log("Skycode extension activated")

	vscode.commands.executeCommand("setContext", "skycode.isDevMode", IS_DEV && IS_DEV === "true")

	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(VscodeWebviewProvider.SIDEBAR_ID, webview, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
	)

	// [SKYCODE-SKYCODE] Initialize DiffSystem V2 after the webview is registered.
	// [SKYCODE] Подчистить временные файлы от прерванных записей (см. cleanupOrphanedTempFiles).
	// Фоном и молча: к работе расширения это не относится, блокировать старт незачем.
	cleanupOrphanedTempFiles().catch((error) => {
		Logger.warn("[Skycode] Orphaned temp file cleanup failed:", error)
	})

	// Disk reads and git watchers can be slow on cold start; they must not block
	// resolving the Skycode view.
	initDiffSystem(context, false, new VscodeDiffHost())
		.then(() => {
			Logger.log("[Skycode] DiffSystem V2 initialized successfully (cleared old diffs)")
			context.subscriptions.push(
				getPendingChangesStorage().onDidChange(() => {
					webview.controller.postStateToWebview()
				}),
			)
		})
		.catch((error) => {
			Logger.warn("[Skycode] DiffSystem V2 failed to initialize (Proposed API may not be available):", error)
		})

	// --- SKYCODE_FORK_BEGIN: auto-open Skycode panel on first launch ---
	try {
		const panelShownKey = "skycode.panelAutoShown"
		if (!context.globalState.get<boolean>(panelShownKey)) {
			// Small delay to let the workbench finish layout
			setTimeout(() => {
				vscode.commands.executeCommand(`${ExtensionRegistryInfo.views.Sidebar}.focus`)
			}, 1500)
			context.globalState.update(panelShownKey, true)
		}
	} catch { /* ignore */ }
	// --- SKYCODE_FORK_END ---

	const { commands } = ExtensionRegistryInfo

	context.subscriptions.push(
		vscode.commands.registerCommand(commands.PlusButton, async () => {
			Logger.log("[DEBUG] plusButtonClicked")

			// [SKYCODE] «+» — новая пустая вкладка; текущая задача остаётся открытой рядом, а не закрывается
			// (раньше закрытие переключало на следующую открытую вкладку, и «+» выглядел как возврат старой задачи)
			const sidebarInstance = WebviewProvider.getInstance()
			await sidebarInstance.controller.newTab()
			await sidebarInstance.controller.postStateToWebview()
			await sendChatButtonClickedEvent()
		}),
	)

	context.subscriptions.push(
		vscode.commands.registerCommand(commands.SettingsButton, () => {
			sendSettingsButtonClickedEvent()
		}),
	)

	context.subscriptions.push(
		vscode.commands.registerCommand(commands.AccountButton, () => {
			// Send event to all subscribers using the gRPC streaming method
			sendAccountButtonClickedEvent()
		}),
	)

	/*
	We use the text document content provider API to show the left side for diff view by creating a
	virtual document for the original content. This makes it readonly so users know to edit the right
	side if they want to keep their changes.

	- This API allows you to create readonly documents in VSCode from arbitrary sources, and works by
	claiming an uri-scheme for which your provider then returns text contents. The scheme must be
	provided when registering a provider and cannot change afterwards.
	- Note how the provider doesn't create uris for virtual documents - its role is to provide contents
	given such an uri. In return, content providers are wired into the open document logic so that
	providers are always considered.
	https://code.visualstudio.com/api/extension-guides/virtual-documents
	*/
	const diffContentProvider = new (class implements vscode.TextDocumentContentProvider {
		provideTextDocumentContent(uri: vscode.Uri): string {
			return Buffer.from(uri.query, "base64").toString("utf-8")
		}
	})()
	context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(DIFF_VIEW_URI_SCHEME, diffContentProvider))

	const handleUri = async (uri: vscode.Uri) => {
		const url = decodeURIComponent(uri.toString())
		const success = await SharedUriHandler.handleUri(url)
		if (!success) {
			Logger.warn("Extension URI handler: Failed to process URI:", uri.toString())
		}
	}
	context.subscriptions.push(vscode.window.registerUriHandler({ handleUri }))

	context.subscriptions.push(
		vscode.commands.registerCommand(commands.TerminalOutput, async () => {
			const terminal = vscode.window.activeTerminal
			if (!terminal) {
				return
			}

			// Save current clipboard content
			const tempCopyBuffer = await readTextFromClipboard()

			try {
				// Copy the *existing* terminal selection (without selecting all)
				await vscode.commands.executeCommand("workbench.action.terminal.copySelection")

				// Get copied content
				const terminalContents = (await readTextFromClipboard()).trim()

				// Restore original clipboard content
				await writeTextToClipboard(tempCopyBuffer)

				if (!terminalContents) {
					// No terminal content was copied (either nothing selected or some error)
					return
				}
				// Ensure the sidebar view is visible but preserve editor focus
				await showWebview(true)

				await sendAddToInputEvent(`Terminal output:\n\`\`\`\n${terminalContents}\n\`\`\``)

				Logger.log("addSelectedTerminalOutputToChat", terminalContents, terminal.name)
			} catch (error) {
				// Ensure clipboard is restored even if an error occurs
				await writeTextToClipboard(tempCopyBuffer)
				Logger.error("Error getting terminal contents:", error)
				HostProvider.window.showMessage({
					type: ShowMessageType.ERROR,
					message: "Failed to get terminal contents",
				})
			}
		}),
	)

	// Register code action provider
	context.subscriptions.push(
		vscode.languages.registerCodeActionsProvider(
			"*",
			new (class implements vscode.CodeActionProvider {
				public static readonly providedCodeActionKinds = [vscode.CodeActionKind.QuickFix, vscode.CodeActionKind.Refactor]

				provideCodeActions(
					document: vscode.TextDocument,
					range: vscode.Range,
					context: vscode.CodeActionContext,
				): vscode.CodeAction[] {
					const CONTEXT_LINES_TO_EXPAND = 3
					const START_OF_LINE_CHAR_INDEX = 0
					const LINE_COUNT_ADJUSTMENT_FOR_ZERO_INDEXING = 1

					const actions: vscode.CodeAction[] = []
					const editor = vscode.window.activeTextEditor // Get active editor for selection check

					// Expand range to include surrounding 3 lines or use selection if broader
					const selection = editor?.selection
					let expandedRange = range
					if (
						editor &&
						selection &&
						!selection.isEmpty &&
						selection.contains(range.start) &&
						selection.contains(range.end)
					) {
						expandedRange = selection
					} else {
						expandedRange = new vscode.Range(
							Math.max(0, range.start.line - CONTEXT_LINES_TO_EXPAND),
							START_OF_LINE_CHAR_INDEX,
							Math.min(
								document.lineCount - LINE_COUNT_ADJUSTMENT_FOR_ZERO_INDEXING,
								range.end.line + CONTEXT_LINES_TO_EXPAND,
							),
							document.lineAt(
								Math.min(
									document.lineCount - LINE_COUNT_ADJUSTMENT_FOR_ZERO_INDEXING,
									range.end.line + CONTEXT_LINES_TO_EXPAND,
								),
							).text.length,
						)
					}

					// Add to Skycode (Always available)
					const addAction = new vscode.CodeAction("Add to Skycode", vscode.CodeActionKind.QuickFix)
					addAction.command = {
						command: commands.AddToChat,
						title: "Add to Skycode",
						arguments: [expandedRange, context.diagnostics],
					}
					actions.push(addAction)

					// Explain with Skycode (Always available)
					const explainAction = new vscode.CodeAction("Explain with Skycode", vscode.CodeActionKind.RefactorExtract) // Using a refactor kind
					explainAction.command = {
						command: commands.ExplainCode,
						title: "Explain with Skycode",
						arguments: [expandedRange],
					}
					actions.push(explainAction)

					// Improve with Skycode (Always available)
					const improveAction = new vscode.CodeAction("Improve with Skycode", vscode.CodeActionKind.RefactorRewrite) // Using a refactor kind
					improveAction.command = {
						command: commands.ImproveCode,
						title: "Improve with Skycode",
						arguments: [expandedRange],
					}
					actions.push(improveAction)

				// Fix with Skycode (Only if diagnostics exist)
				if (context.diagnostics.length > 0) {
					const fixAction = new vscode.CodeAction("Fix with Skycode", vscode.CodeActionKind.QuickFix)
					fixAction.isPreferred = true
					fixAction.command = {
						command: commands.FixWithSkycode,
						title: "Fix with Skycode",
						arguments: [expandedRange, context.diagnostics],
					}
					actions.push(fixAction)
				}
					return actions
				}
			})(),
			{
				providedCodeActionKinds: [
					vscode.CodeActionKind.QuickFix,
					vscode.CodeActionKind.RefactorExtract,
					vscode.CodeActionKind.RefactorRewrite,
				],
			},
		),
	)

	// Register the command handlers
	context.subscriptions.push(
		vscode.commands.registerCommand(commands.AddToChat, async (range?: vscode.Range, diagnostics?: vscode.Diagnostic[]) => {
			const context = await getContextForCommand(range, diagnostics)
			if (!context) {
				return
			}
			await addToSkycode(context.controller, context.commandContext)
		}),
	)
	context.subscriptions.push(
		vscode.commands.registerCommand(commands.FixWithSkycode, async (range: vscode.Range, diagnostics: vscode.Diagnostic[]) => {
			const context = await getContextForCommand(range, diagnostics)
			if (!context) {
				return
			}
			await fixWithSkycode(context.controller, context.commandContext)
		}),
	)
	context.subscriptions.push(
		vscode.commands.registerCommand(commands.ExplainCode, async (range: vscode.Range) => {
			const context = await getContextForCommand(range)
			if (!context) {
				return
			}
			await explainWithSkycode(context.controller, context.commandContext)
		}),
	)
	context.subscriptions.push(
		vscode.commands.registerCommand(commands.ImproveCode, async (range: vscode.Range) => {
			const context = await getContextForCommand(range)
			if (!context) {
				return
			}
			await improveWithSkycode(context.controller, context.commandContext)
		}),
	)

	// Inline Edit (Ctrl+Shift+K)
	context.subscriptions.push(
		vscode.commands.registerCommand(commands.InlineEdit, async () => {
			await executeInlineEdit(StateManager.get())
		}),
	)

	context.subscriptions.push(
		vscode.commands.registerCommand(commands.FocusChatInput, async (preserveEditorFocus: boolean = false) => {
			const webview = WebviewProvider.getInstance() as VscodeWebviewProvider

			// Show the webview
			const webviewView = webview.getWebview()
			if (webviewView) {
				if (preserveEditorFocus) {
					// Only make webview visible without forcing focus
					webviewView.show(false)
				} else {
					// Show and force focus (default behavior for explicit focus actions)
					webviewView.show(true)
				}
			}

			// Send show webview event with preserveEditorFocus flag
			sendShowWebviewEvent(preserveEditorFocus)
		}),
	)

	// Register Jupyter Notebook command handlers
	const NOTEBOOK_EDIT_INSTRUCTIONS = `Special considerations for using replace_in_file on *.ipynb files:
* Jupyter notebook files are JSON format with specific structure for source code cells
* Source code in cells is stored as JSON string arrays ending with explicit \\n characters and commas
* Always match the exact JSON format including quotes, commas, and escaped newlines.`

	// Helper to get notebook context for Jupyter commands
	async function getNotebookCommandContext(range?: vscode.Range, diagnostics?: vscode.Diagnostic[]) {
		const activeNotebook = vscode.window.activeNotebookEditor
		if (!activeNotebook) {
			HostProvider.window.showMessage({
				type: ShowMessageType.ERROR,
				message: "No active Jupyter notebook found. Please open a .ipynb file first.",
			})
			return null
		}

		const ctx = await getContextForCommand(range, diagnostics)
		if (!ctx) {
			return null
		}

		const filePath = ctx.commandContext.filePath || ""
		let cellJson: string | null = null
		if (activeNotebook.notebook.cellCount > 0) {
			const cellIndex = activeNotebook.notebook.cellAt(activeNotebook.selection.start).index
			cellJson = await findMatchingNotebookCell(filePath, cellIndex)
		}

		return { ...ctx, cellJson }
	}

	context.subscriptions.push(
		vscode.commands.registerCommand(
			commands.JupyterGenerateCell,
			async (range?: vscode.Range, diagnostics?: vscode.Diagnostic[]) => {
				const userPrompt = await showJupyterPromptInput(
					"Generate Notebook Cell",
					"Enter your prompt for generating notebook cell (press Enter to confirm & Esc to cancel)",
				)
				if (!userPrompt) { return }

				const ctx = await getNotebookCommandContext(range, diagnostics)
				if (!ctx) { return }

				const notebookContext = `User prompt: ${userPrompt}
Insert a new Jupyter notebook cell above or below the current cell based on user prompt.
${NOTEBOOK_EDIT_INSTRUCTIONS}

Current Notebook Cell Context (JSON, sanitized of image data):
\`\`\`json
${ctx.cellJson || "{}"}
\`\`\``

				await addToSkycode(ctx.controller, ctx.commandContext, notebookContext)
			},
		),
	)

	context.subscriptions.push(
		vscode.commands.registerCommand(
			commands.JupyterExplainCell,
			async (range?: vscode.Range, diagnostics?: vscode.Diagnostic[]) => {
				const ctx = await getNotebookCommandContext(range, diagnostics)
				if (!ctx) { return }

				const notebookContext = ctx.cellJson
					? `\n\nCurrent Notebook Cell Context (JSON, sanitized of image data):\n\`\`\`json\n${ctx.cellJson}\n\`\`\``
					: undefined

				await explainWithSkycode(ctx.controller, ctx.commandContext, notebookContext)
			},
		),
	)

	context.subscriptions.push(
		vscode.commands.registerCommand(
			commands.JupyterImproveCell,
			async (range?: vscode.Range, diagnostics?: vscode.Diagnostic[]) => {
				const userPrompt = await showJupyterPromptInput(
					"Improve Notebook Cell",
					"Enter your prompt for improving the current notebook cell (press Enter to confirm & Esc to cancel)",
				)
				if (!userPrompt) { return }

				const ctx = await getNotebookCommandContext(range, diagnostics)
				if (!ctx) { return }

				const notebookContext = `User prompt: ${userPrompt}
${NOTEBOOK_EDIT_INSTRUCTIONS}

Current Notebook Cell Context (JSON, sanitized of image data):
\`\`\`json
${ctx.cellJson || "{}"}
\`\`\``

				await improveWithSkycode(ctx.controller, ctx.commandContext, notebookContext)
			},
		),
	)

	// [SKYCODE-SKYCODE] Register indexing commands
	context.subscriptions.push(
		vscode.commands.registerCommand("skycode.indexing.reindex", async () => {
			if (indexingService) { await indexingService.handleCommand("reindex") }
		}),
		vscode.commands.registerCommand("skycode.indexing.clear", async () => {
			if (indexingService) { await indexingService.handleCommand("clear") }
		}),
		vscode.commands.registerCommand("skycode.indexing.pause", () => {
			if (indexingService) { indexingService.handleCommand("pause") }
		}),
		vscode.commands.registerCommand("skycode.indexing.resume", () => {
			if (indexingService) { indexingService.handleCommand("resume") }
		}),
		vscode.commands.registerCommand("skycode.indexing.clearEmbeddingCache", async () => {
			if (indexingService) { await indexingService.handleCommand("clearEmbeddingCache") }
		}),
	)

	// [SKYCODE-SKYCODE] Indexing status bar item
	const indexingStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50)
	indexingStatusBar.command = "skycode.indexing.reindex"
	context.subscriptions.push(indexingStatusBar)

	if (indexingService) {
		// [SKYCODE-PERF] Track the "complete -> hide" timeout so we can both replace it
		// when state changes faster than 10s and clear it on extension dispose.
		let completeHideTimer: ReturnType<typeof setTimeout> | null = null
		context.subscriptions.push({
			dispose: () => {
				if (completeHideTimer) {
					clearTimeout(completeHideTimer)
					completeHideTimer = null
				}
			},
		})
		const updateStatusBar = (progress: import("@shared/IndexingTypes").IndexingProgress) => {
			if (completeHideTimer && progress.status !== "complete") {
				clearTimeout(completeHideTimer)
				completeHideTimer = null
			}
			switch (progress.status) {
				case "indexing": {
					const phase = progress.phase ?? "idle"
					if (phase === "loading_model") {
						// allow-any-unicode-next-line
						indexingStatusBar.text = `$(sync~spin) Skycode: Загрузка модели...`
						// allow-any-unicode-next-line
						indexingStatusBar.tooltip = "Загружается ML-модель для эмбеддинга"
					} else if (phase === "embedding") {
						const pct = progress.chunksTotal > 0 ? Math.round((progress.chunksIndexed / progress.chunksTotal) * 100) : 0
						// allow-any-unicode-next-line
						indexingStatusBar.text = `$(sync~spin) Skycode: Эмбеддинг ${progress.chunksIndexed}/${progress.chunksTotal} (${pct}%)`
						// allow-any-unicode-next-line
						indexingStatusBar.tooltip = `Эмбеддинг чанков: ${progress.chunksIndexed}/${progress.chunksTotal}`
					} else if (phase === "saving") {
						// allow-any-unicode-next-line
						indexingStatusBar.text = `$(sync~spin) Skycode: Сохранение индекса...`
						// allow-any-unicode-next-line
						indexingStatusBar.tooltip = "Запись индекса на диск"
					} else {
						// allow-any-unicode-next-line
						indexingStatusBar.text = `$(sync~spin) Skycode: Обход ${progress.filesIndexed}/${progress.filesTotal}`
						indexingStatusBar.tooltip = progress.currentFile
							// allow-any-unicode-next-line
							? `Индексируется: ${progress.currentFile}`
							// allow-any-unicode-next-line
							: "Обход файлов..."
					}
					indexingStatusBar.show()
					break
				}
				case "complete":
					// allow-any-unicode-next-line
					indexingStatusBar.text = `$(database) Skycode: ${progress.chunksIndexed} чанков`
					// allow-any-unicode-next-line
					indexingStatusBar.tooltip = "Индекс кодовой базы готов. Нажмите для переиндексации."
					indexingStatusBar.show()
					// Hide after 10 seconds if complete
					if (completeHideTimer) {
						clearTimeout(completeHideTimer)
					}
					completeHideTimer = setTimeout(() => {
						completeHideTimer = null
						if (indexingService?.getProgress().status === "complete") {
							indexingStatusBar.hide()
						}
					}, 10000)
					break
				case "error":
					// allow-any-unicode-next-line
					indexingStatusBar.text = `$(error) Skycode: Ошибка индексации`
					// allow-any-unicode-next-line
					indexingStatusBar.tooltip = progress.errorMessage || "Произошла ошибка при индексации"
					indexingStatusBar.show()
					break
				case "paused":
					// allow-any-unicode-next-line
					indexingStatusBar.text = `$(debug-pause) Skycode: Пауза`
					// allow-any-unicode-next-line
					indexingStatusBar.tooltip = "Индексация приостановлена"
					indexingStatusBar.show()
					break
				default:
					indexingStatusBar.hide()
					break
			}
		}

		context.subscriptions.push(
			indexingService.onProgressChanged(updateStatusBar),
		)
	}

	// Register pending changes commands (TreeView provider not yet implemented — stubs to prevent "not found" errors)
	context.subscriptions.push(
		vscode.commands.registerCommand("skycode.pendingChanges.refresh", () => {
			// TreeView refresh — no-op until PendingChangesProvider is implemented
		}),
		vscode.commands.registerCommand("skycode.pendingChanges.openFile", () => {}),
		vscode.commands.registerCommand("skycode.pendingChanges.acceptAll", async () => {
			await vscode.commands.executeCommand("skycode.diff.clearAll")
		}),
		vscode.commands.registerCommand("skycode.pendingChanges.rejectAll", async () => {
			const diffSystem = (await import("./core/diff-v2")).getDiffSystem()
			if (diffSystem) {
				await diffSystem.rejectAll()
			}
		}),
		vscode.commands.registerCommand("skycode.pendingChanges.acceptFile", () => {
			vscode.commands.executeCommand("skycode.diff.acceptAllInFile")
		}),
		vscode.commands.registerCommand("skycode.pendingChanges.rejectFile", () => {
			vscode.commands.executeCommand("skycode.diff.rejectAllInFile")
		}),
	)

	// Register the reconstructTaskHistory command handler
	context.subscriptions.push(
		vscode.commands.registerCommand(commands.ReconstructTaskHistory, async () => {
			const { reconstructTaskHistory } = await import("./core/commands/reconstructTaskHistory")
			await reconstructTaskHistory()
		}),
	)

	// Register the generateGitCommitMessage command handler
	context.subscriptions.push(
		vscode.commands.registerCommand(commands.GenerateCommit, async (scm) => {
			generateCommitMsg(webview.controller.stateManager, scm)
		}),
		vscode.commands.registerCommand(commands.AbortCommit, () => {
			abortCommitGeneration()
		}),
	)

	return createSkycodeAPI(webview.controller)
}

async function showJupyterPromptInput(title: string, placeholder: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		const quickPick = vscode.window.createQuickPick()
		quickPick.title = title
		quickPick.placeholder = placeholder
		quickPick.ignoreFocusOut = true

		// Allow free text input
		quickPick.canSelectMany = false

		let userInput = ""

		quickPick.onDidChangeValue((value) => {
			userInput = value
			// Update items to show the current input
			if (value) {
				quickPick.items = [
					{
						label: "$(check) Use this prompt",
						detail: value,
						alwaysShow: true,
					},
				]
			} else {
				quickPick.items = []
			}
		})

		quickPick.onDidAccept(() => {
			if (userInput) {
				resolve(userInput)
				quickPick.hide()
			}
		})

		quickPick.onDidHide(() => {
			if (!userInput) {
				resolve(undefined)
			}
			quickPick.dispose()
		})

		quickPick.show()
	})
}

function setupHostProvider(context: ExtensionContext) {
	Logger.log("Setting up vscode host providers...")

	const createWebview = () => new VscodeWebviewProvider(context)
	const createDiffView = () => new VscodeDiffViewProvider()
	const createCommentReview = () => getVscodeCommentReviewController()
	const createTerminalManager = () => new VscodeTerminalManager()
	const outputChannel = vscode.window.createOutputChannel("Skycode")
	context.subscriptions.push(outputChannel)

	// Use a local HTTP server for auth callbacks instead of the skycode:// URI scheme.
	// The URI scheme launches a new Electron instance in dev mode which doesn't share
	// the single-instance lock with the running IDE, causing a second window to open.
	const getCallbackUrl = async () => {
		const authHandler = AuthHandler.getInstance()
		authHandler.setEnabled(true)
		return await authHandler.getCallbackUrl()
	}
	HostProvider.initialize(
		createWebview,
		createDiffView,
		createCommentReview,
		createTerminalManager,
		vscodeHostBridgeClient,
		outputChannel.appendLine,
		getCallbackUrl,
		getBinaryLocation,
		context.extensionUri.fsPath,
		context.globalStorageUri.fsPath,
		vscodeTaskEditorHost,
	)
}

async function getBinaryLocation(name: string): Promise<string> {
	// The only binary currently supported is the rg binary from the VSCode installation.
	if (!name.startsWith("rg")) {
		throw new Error(`Binary '${name}' is not supported`)
	}

	const checkPath = async (pkgFolder: string) => {
		const fullPathResult = workspaceResolver.resolveWorkspacePath(
			vscode.env.appRoot,
			path.join(pkgFolder, name),
			"Services.ripgrep.getBinPath",
		)
		const fullPath = typeof fullPathResult === "string" ? fullPathResult : fullPathResult.absolutePath
		return (await fileExistsAtPath(fullPath)) ? fullPath : undefined
	}

	// [SKYCODE] Новые VS Code (1.14x) кладут ripgrep в @vscode/ripgrep-universal/bin/<платформа>-<архитектура>
	const universal = `@vscode/ripgrep-universal/bin/${process.platform}-${process.arch}/`
	const binPath =
		(await checkPath("node_modules/@vscode/ripgrep/bin/")) ||
		(await checkPath("node_modules/vscode-ripgrep/bin")) ||
		(await checkPath("node_modules.asar.unpacked/vscode-ripgrep/bin/")) ||
		(await checkPath("node_modules.asar.unpacked/@vscode/ripgrep/bin/")) ||
		(await checkPath(`node_modules.asar.unpacked/${universal}`)) ||
		(await checkPath(`node_modules/${universal}`))
	if (!binPath) {
		throw new Error("Could not find ripgrep binary")
	}
	return binPath
}

// [SKYCODE-PERF] Track the dev watcher so we can dispose it on deactivate.
let _devWatcher: vscode.FileSystemWatcher | null = null

// This method is called when your extension is deactivated
export async function deactivate() {
	Logger.log("Skycode extension deactivating, cleaning up resources...")

	// Stop periodic temp file cleanup
	SkycodeTempManager.stopPeriodicCleanup()

	tearDown()

	// Kill any running hook processes to prevent zombies
	await HookProcessRegistry.terminateAll()

	// Clean up hook discovery cache
	HookDiscoveryCache.getInstance().dispose()

	// Clean up comment review controller
	disposeVscodeCommentReviewController()

	// [SKYCODE-PERF] Dispose dev watcher (if any) to release the underlying chokidar
	if (_devWatcher) {
		try {
			_devWatcher.dispose()
		} catch {
			// already disposed
		}
		_devWatcher = null
	}

	Logger.log("Skycode extension deactivated")
}

// TODO: Find a solution for automatically removing DEV related content from production builds.
//  This type of code is fine in production to keep. We just will want to remove it from production builds
//  to bring down built asset sizes.
//
// This is a workaround to reload the extension when the source code changes
// since vscode doesn't support hot reload for extensions
const IS_DEV = process.env.IS_DEV
const DEV_WORKSPACE_FOLDER = process.env.DEV_WORKSPACE_FOLDER

// Set up development mode file watcher
if (IS_DEV && IS_DEV !== "false") {
	assert(DEV_WORKSPACE_FOLDER, "DEV_WORKSPACE_FOLDER must be set in development")
	_devWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(DEV_WORKSPACE_FOLDER, "src/**/*"))

	_devWatcher.onDidChange(({ scheme, path }) => {
		Logger.info(`${scheme} ${path} changed. Reloading VSCode...`)

		vscode.commands.executeCommand("workbench.action.reloadWindow")
	})
}
