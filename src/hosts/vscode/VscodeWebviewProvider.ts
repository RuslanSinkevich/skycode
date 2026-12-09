import { sendShowWebviewEvent } from "@core/controller/ui/subscribeToShowWebview"
import { WebviewProvider } from "@core/webview"
import * as vscode from "vscode"
import { handleGrpcRequest, handleGrpcRequestCancel } from "@/core/controller/grpc-handler"
import { HostProvider } from "@/hosts/host-provider"
import { ExtensionRegistryInfo } from "@/registry"
import type { ExtensionMessage } from "@/shared/ExtensionMessage"
import { Logger } from "@/shared/services/Logger"
import { WebviewMessage } from "@/shared/WebviewMessage"
import { createEngineSettingsStatusReader } from "./EngineSettingsStatus"
import { localUiUrl, managedEngineStatus, stopManagedEngine } from "@/engine/EngineManager"

/**
 * Allowlist of `skycode.indexing.*` keys the webview can modify.
 * Must match entries declared in `package.json > contributes.configuration.properties`.
 */
const ALLOWED_INDEXING_CONFIG_KEYS = new Set<string>([
	"mode",
	"localModel",
	"remoteApiUrl",
	"remoteApiKey",
	"remoteModel",
	"maxFileSize",
	"ignoredPatterns",
])

/*
https://github.com/microsoft/vscode-webview-ui-toolkit-samples/blob/main/default/weather-webview/src/providers/WeatherViewProvider.ts
https://github.com/KumarVariable/vscode-extension-sidebar-html/blob/master/src/customSidebarViewProvider.ts
*/

export class VscodeWebviewProvider extends WebviewProvider<vscode.ExtensionContext> implements vscode.WebviewViewProvider {
	// Used in package.json as the view's id. This value cannot be changed due to how vscode caches
	// views based on their id, and updating the id would break existing instances of the extension.
	public static readonly SIDEBAR_ID = ExtensionRegistryInfo.views.Sidebar

	private webview?: vscode.WebviewView
	private disposables: vscode.Disposable[] = []
	private readonly readEngineSettingsStatus = createEngineSettingsStatusReader()

	private localEngineWorkspace(): string | undefined {
		const folders = vscode.workspace.workspaceFolders
		return !vscode.env.remoteName && vscode.workspace.isTrusted && folders?.length === 1 && folders[0].uri.scheme === "file"
			? folders[0].uri.fsPath
			: undefined
	}

	override getWebviewUrl(path: string) {
		if (!this.webview) {
			throw new Error("Webview not initialized")
		}
		const uri = this.webview.webview.asWebviewUri(vscode.Uri.file(path))
		return uri.toString()
	}

	override getCspSource() {
		if (!this.webview) {
			throw new Error("Webview not initialized")
		}
		return this.webview.webview.cspSource
	}

	override isVisible() {
		return this.webview?.visible || false
	}

	public getWebview(): vscode.WebviewView | undefined {
		return this.webview
	}

	/**
	 * Initializes and sets up the webview when it's first created.
	 *
	 * @param webviewView - The sidebar webview view instance to be resolved
	 * @returns A promise that resolves when the webview has been fully initialized
	 */
	public async resolveWebviewView(webviewView: vscode.WebviewView): Promise<void> {
		this.disposeWebviewView()
		this.webview = webviewView

		webviewView.webview.options = {
			// Allow scripts in the webview
			enableScripts: true,
			localResourceRoots: [vscode.Uri.file(HostProvider.get().extensionFsPath)],
		}

		webviewView.webview.html =
			this.context.extensionMode === vscode.ExtensionMode.Development
				? await this.getHMRHtmlContent()
				: this.getHtmlContent()

		// Sets up an event listener to listen for messages passed from the webview view context
		// and executes code based on the message that is received
		this.setWebviewMessageListener(webviewView.webview)

		// Listen for when the sidebar becomes visible
		// https://github.com/microsoft/vscode-discussions/discussions/840

		// onDidChangeVisibility is only available on the sidebar webview
		// Otherwise WebviewView and WebviewPanel have all the same properties except for this visibility listener
		// WebviewPanel is not currently used in the extension
		webviewView.onDidChangeVisibility(
			async () => {
				if (this.webview?.visible) {
					// View becoming visible should not steal editor focus.
					await sendShowWebviewEvent(true)
				}
			},
			null,
			this.disposables,
		)

		// Listen for when the view is disposed
		// This happens when the user closes the view or when the view is closed programmatically
		webviewView.onDidDispose(
			() => {
				this.disposeWebviewView()
			},
			null,
			this.disposables,
		)

		// if the extension is starting a new session, clear previous task state
		this.controller.clearTask()

		HostProvider.get().logToChannel("Webview view resolved")

		// Title setting logic removed to allow VSCode to use the container title primarily.
	}

	/**
	 * Sets up an event listener to listen for messages passed from the webview context and
	 * executes code based on the message that is received.
	 *
	 * IMPORTANT: When passing methods as callbacks in JavaScript/TypeScript, the method's
	 * 'this' context can be lost. This happens because the method is passed as a
	 * standalone function reference, detached from its original object.
	 *
	 * The Problem:
	 * Doing: webview.onDidReceiveMessage(this.controller.handleWebviewMessage)
	 * Would cause 'this' inside handleWebviewMessage to be undefined or wrong,
	 * leading to "TypeError: this.setUserInfo is not a function"
	 *
	 * The Solution:
	 * We wrap the method call in an arrow function, which:
	 * 1. Preserves the lexical scope's 'this' binding
	 * 2. Ensures handleWebviewMessage is called as a method on the controller instance
	 * 3. Maintains access to all controller methods and properties
	 *
	 * Alternative solutions could use .bind() or making handleWebviewMessage an arrow
	 * function property, but this approach is clean and explicit.
	 *
	 * @param webview The webview instance to attach the message listener to
	 */
	private setWebviewMessageListener(webview: vscode.Webview) {
		webview.onDidReceiveMessage(
			(message) => {
				this.handleWebviewMessage(message)
			},
			null,
			this.disposables,
		)
	}

	/**
	 * Sets up an event listener to listen for messages passed from the webview context and
	 * executes code based on the message that is received.
	 *
	 * @param webview A reference to the extension webview
	 */
	async handleWebviewMessage(message: WebviewMessage) {
		const postMessageToWebview = (response: ExtensionMessage) => this.postMessageToWebview(response)

		switch (message.type) {
			case "grpc_request": {
				if (message.grpc_request) {
					await handleGrpcRequest(this.controller, postMessageToWebview, message.grpc_request)
				}
				break
			}
			case "grpc_request_cancel": {
				if (message.grpc_request_cancel) {
					await handleGrpcRequestCancel(postMessageToWebview, message.grpc_request_cancel)
				}
				break
			}
			case "executeVsCodeCommand": {
				// [DEV TOOLS] Execute VS Code command directly from webview.
				// Only allowed in Development mode to avoid giving the webview a general command-exec channel in release builds.
				if (this.context.extensionMode !== vscode.ExtensionMode.Development) {
					Logger.warn(`[executeVsCodeCommand] ignored in non-development mode`)
					break
				}
				if (message.executeVsCodeCommand) {
					const { command, args } = message.executeVsCodeCommand
					try {
						await vscode.commands.executeCommand(command, ...(args || []))
						Logger.log(`[DEV] Executed command: ${command}`)
					} catch (error) {
						Logger.error(`[DEV] Failed to execute command ${command}:`, error)
					}
				}
				break
			}
			case "updateIndexingConfig": {
				// [SKYCODE-SKYCODE] Update indexing configuration from webview.
				// Only known, user-settable indexing keys are accepted — protects against
				// a compromised webview writing arbitrary configuration entries.
				if (message.indexingConfigUpdate) {
					const { key, value } = message.indexingConfigUpdate
					if (!ALLOWED_INDEXING_CONFIG_KEYS.has(key)) {
						Logger.warn(`[Indexing] rejected config key: ${key}`)
						break
					}
					try {
						const cfg = vscode.workspace.getConfiguration("skycode.indexing")
						await cfg.update(key, value, vscode.ConfigurationTarget.Global)
					} catch (error) {
						Logger.error(`[Indexing] Failed to update config ${key}:`, error)
					}
				}
				break
			}
			case "indexingCommand": {
				// [SKYCODE-SKYCODE] Execute indexing command from webview
				if (message.indexingCommandAction) {
					const cmdMap: Record<string, string> = {
						reindex: "skycode.indexing.reindex",
						clear: "skycode.indexing.clear",
						clearEmbeddingCache: "skycode.indexing.clearEmbeddingCache",
						pause: "skycode.indexing.pause",
						resume: "skycode.indexing.resume",
					}
					const cmd = cmdMap[message.indexingCommandAction]
					if (cmd) {
						await vscode.commands.executeCommand(cmd)
					}
				}
				break
			}
			case "externalAccessCommand": {
				const request = message.externalAccessCommand
				if (!request) break
				try {
					switch (request.action) {
						case "start":
							await vscode.commands.executeCommand(
								"skycode.externalAccess.start",
								request.mode,
								request.port,
								request.autoConnect === true,
							)
							break
						case "stop":
							await vscode.commands.executeCommand("skycode.externalAccess.stop")
							break
						case "copy":
							await vscode.commands.executeCommand("skycode.externalAccess.copy")
							break
						case "save":
							await vscode.commands.executeCommand("skycode.externalAccess.save")
							break
						case "embedded-connect":
							await vscode.commands.executeCommand("skycode.engine.connect")
							break
						case "embedded-launch-approval":
							if (typeof request.requiresLaunchApproval === "boolean") {
								await vscode.commands.executeCommand(
									"skycode.engine.setLaunchApproval",
									request.requiresLaunchApproval,
								)
							}
							break
						case "embedded-auto-connect":
							if (typeof request.autoConnect === "boolean") {
								await vscode.commands.executeCommand("skycode.engine.setAutoConnect", request.autoConnect)
							}
							break
						case "embedded-delegate":
							if (typeof request.delegatesApprovals === "boolean") {
								await vscode.commands.executeCommand("skycode.engine.setDelegation", request.delegatesApprovals)
							}
							break
						case "embedded-stop":
							await vscode.commands.executeCommand("skycode.engine.stop")
							break
						case "standalone-open": {
							const workspace = this.localEngineWorkspace()
							if (!workspace) return
							const url = await localUiUrl(workspace)
							if (workspace === this.localEngineWorkspace()) await vscode.env.openExternal(vscode.Uri.parse(url))
							break
						}
						case "standalone-stop": {
							const workspace = this.localEngineWorkspace()
							if (!workspace) return
							const before = await managedEngineStatus(workspace)
							if (!before.running || !before.managed || before.busy) break
							const choice = await vscode.window.showWarningMessage(
								"Stop the standalone Skycode Engine?",
								{ modal: true },
								"Stop",
							)
							if (choice !== "Stop" || workspace !== this.localEngineWorkspace()) break
							const current = await managedEngineStatus(workspace)
							if (!current.running || current.instanceId !== before.instanceId || current.busy || !current.managed)
								break
							await stopManagedEngine(workspace)
							break
						}
						case "status":
							break
						default:
							return
					}
					const workspace = this.localEngineWorkspace()
					const view = this.webview
					const engine = await this.readEngineSettingsStatus(workspace)
					const state = await vscode.commands.executeCommand<Record<string, unknown>>("skycode.externalAccess.status")
					if (view === this.webview && workspace === this.localEngineWorkspace()) {
						await view?.webview.postMessage({ type: "externalAccessState", state: { ...state, engine } })
					}
				} catch {
					await this.webview?.webview.postMessage({ type: "externalAccessState", state: { error: true } })
				}
				break
			}
			case "dismissIndexingPrompt": {
				await this.controller.context.globalState.update("skycode.indexingPromptDismissed", true)
				await this.controller.postStateToWebview()
				break
			}
			default: {
				Logger.error("Received unhandled WebviewMessage type:", JSON.stringify(message))
			}
		}
	}

	/**
	 * Sends a message from the extension to the webview.
	 *
	 * @param message - The message to send to the webview
	 * @returns A thenable that resolves to a boolean indicating success, or undefined if the webview is not available
	 */
	private async postMessageToWebview(message: ExtensionMessage): Promise<boolean | undefined> {
		return this.webview?.webview.postMessage(message)
	}

	/**
	 * [SKYCODE-SKYCODE] Send a lightweight message directly to the webview, bypassing gRPC state.
	 * Used for frequent updates like indexing progress that would be too slow via postStateToWebview.
	 */
	public postDirectMessage(msg: { type: string; data: unknown }): void {
		this.webview?.webview.postMessage(msg)
	}

	private disposeWebviewView(): void {
		while (this.disposables.length) {
			const x = this.disposables.pop()
			if (x) {
				x.dispose()
			}
		}
		this.webview = undefined
	}

	override async dispose() {
		this.disposeWebviewView()
		await super.dispose()
	}
}
