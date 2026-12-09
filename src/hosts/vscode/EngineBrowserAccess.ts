import * as vscode from "vscode"
import path from "node:path"
import type { Controller } from "@/core/controller"
import { startEngineServer } from "@/engine/EngineWebSocketServer"
import { discoverEnginePairing } from "@/engine/EnginePairing"
import { createVscodeExternalAgent } from "@/services/external-access/VscodeExternalAgent"
import { getEmbeddedAccessStatus, requiresEmbeddedLaunchApproval } from "./EngineSettingsStatus"

export function registerEngineBrowserAccess(
	context: vscode.ExtensionContext,
	controller: Controller,
	legacyBusy: () => boolean,
	launchPreference: {
		read: (key?: "autoConnect" | "delegate") => unknown
		write: (value: boolean, key?: "autoConnect" | "delegate") => PromiseLike<void>
	},
) {
	let server: Awaited<ReturnType<typeof startEngineServer>> | undefined
	let starting = false
	let stopping: Promise<void> | undefined
	let revision = 0
	let changingPolicy = false
	const requiresApproval = () => requiresEmbeddedLaunchApproval(launchPreference.read())
	const autoConnect = () => launchPreference.read("autoConnect") === true
	const delegated = () => launchPreference.read("delegate") === true
	const root = () => {
		const folders = vscode.workspace.workspaceFolders
		return folders?.length === 1 && folders[0].uri.scheme === "file" ? folders[0].uri.fsPath : undefined
	}
	const isBusy = () => starting || !!stopping || !!server
	const status = () => ({
		...getEmbeddedAccessStatus(
			starting,
			!!stopping,
			server ? { mcp: !!server.agentToken, busy: server.isBusy() } : undefined,
		),
		requiresLaunchApproval: requiresApproval(),
		autoConnect: autoConnect(),
		delegatesApprovals: delegated(),
	})
	const setLaunchApproval = async (value: unknown) => {
		if (
			typeof value !== "boolean" ||
			isBusy() ||
			changingPolicy ||
			!root() ||
			!vscode.workspace.isTrusted ||
			vscode.env.remoteName
		)
			return
		changingPolicy = true
		try {
			await launchPreference.write(value)
		} finally {
			changingPolicy = false
		}
	}
	const setPolicy = async (key: "autoConnect" | "delegate", value: unknown) => {
		const workspace = root()
		if (
			typeof value !== "boolean" ||
			isBusy() ||
			changingPolicy ||
			!workspace ||
			!vscode.workspace.isTrusted ||
			vscode.env.remoteName
		)
			return
		changingPolicy = true
		const version = revision
		try {
			if (value) {
				const detail =
					key === "autoConnect"
						? "Allow MCP to start automatically when this trusted local workspace opens, using its saved launch and delegation settings. Disconnect revokes automatic startup. The endpoint uses a fresh restricted token."
						: "Allow paired external clients to approve or reject individual terminal commands for their own tasks, including commands Skycode would otherwise ask you to approve. This does not authorize other approvals or changes to permission settings. This preference applies to future connections, including automatic startup if enabled. Only enable for clients you trust."
				if (
					(await vscode.window.showWarningMessage(
						"Authorize Skycode MCP preference?",
						{ modal: true, detail },
						"Authorize",
					)) !== "Authorize"
				)
					return
			}
			if (version !== revision || root() !== workspace || !vscode.workspace.isTrusted || isBusy()) return
			await launchPreference.write(value, key)
		} finally {
			changingPolicy = false
		}
	}
	const stop = async () => {
		revision++
		if (stopping) return stopping
		const previous = server
		server = undefined
		if (!previous) return
		const closing = previous.close()
		stopping = closing
		try {
			await closing
		} finally {
			if (stopping === closing) stopping = undefined
		}
	}
	const requestStop = async () => {
		if (starting || stopping || !server) return
		if (server.isBusy()) {
			void vscode.window.showWarningMessage("Finish active tasks and close the Engine browser before disconnecting.")
			return
		}
		// Revoke the listener synchronously before awaiting storage, so no new job can arrive.
		await Promise.all([stop(), launchPreference.write(false, "autoConnect")])
	}
	const open = async (mcpOnly = false, automatic = false) => {
		if (starting || stopping || changingPolicy || legacyBusy()) {
			void vscode.window.showWarningMessage("Stop legacy external access before starting the Engine API.")
			return
		}
		if (server) {
			if (mcpOnly) {
				void vscode.window.showInformationMessage(
					server.agentToken
						? "Skycode MCP is already connected to this editor."
						: "Stop browser-only Engine access before connecting MCP.",
				)
			} else {
				await vscode.env.openExternal(vscode.Uri.parse(server.url + "/#token=" + server.token))
			}
			return
		}
		const workspace = root()
		if (vscode.env.remoteName || !vscode.workspace.isTrusted || !workspace) {
			void vscode.window.showWarningMessage("Skycode Engine requires one trusted local workspace.")
			return
		}
		if (automatic && (!mcpOnly || !autoConnect())) return
		const confirmLaunch = requiresApproval()
		const delegate = delegated()
		const launchNotice = confirmLaunch
			? "Each task launch requires local confirmation."
			: "Paired MCP clients can launch tasks without further confirmation. Tasks may read or edit files and execute commands under your existing Skycode settings; this is not a sandbox."
		const approvalNotice = delegate
			? " Paired clients may approve individual terminal commands for their own tasks."
			: " Tool approvals remain local."
		const selected = automatic
			? "Connect MCP"
			: await vscode.window.showWarningMessage(
					mcpOnly ? "Connect external agents to this Skycode editor?" : "Enable Skycode Engine browser access?",
					{
						modal: true,
						detail: mcpOnly
							? "Use the existing editor controller through a restricted local MCP token. " +
								launchNotice +
								approvalNotice +
								" Stop the Engine API to revoke access."
							: "The loopback browser session can use the same controller, settings, files and tools as this window. Keep its token private. The optional MCP adapter uses a separate restricted token. " +
								launchNotice +
								approvalNotice +
								" Stop the Engine API to revoke access.",
					},
					...(mcpOnly ? ["Connect MCP"] : ["Browser only", "Browser and MCP"]),
				)
		if (
			!selected ||
			starting ||
			stopping ||
			changingPolicy ||
			server ||
			legacyBusy() ||
			!vscode.workspace.isTrusted ||
			root() !== workspace ||
			requiresApproval() !== confirmLaunch ||
			delegated() !== delegate ||
			(automatic && !autoConnect())
		)
			return
		const version = revision
		starting = true
		const valid = () => version === revision && vscode.workspace.isTrusted && root() === workspace
		try {
			// Do not attach a second writer to a workspace with a standalone pairing.
			// Stale or invalid pairing records require local resolution, not silent fallback.
			if (await discoverEnginePairing(workspace, "standalone")) {
				void vscode.window.showWarningMessage(
					"Standalone Skycode Engine is paired to this workspace. Stop it locally before connecting the editor.",
				)
				return
			}
			if (automatic && (await discoverEnginePairing(workspace, "embedded"))) {
				void vscode.window.showWarningMessage(
					"An embedded MCP receipt already exists. Connect manually after checking the previous editor.",
				)
				return
			}
			if (!valid() || legacyBusy() || (automatic && !autoConnect())) return
			const launcher =
				selected === "Browser and MCP" || selected === "Connect MCP"
					? createVscodeExternalAgent(
							controller,
							workspace,
							{
								workspaceMatches: valid,
								warn: (message) => {
									void vscode.window.showWarningMessage(message)
								},
								confirm: async (message, detail) =>
									(await vscode.window.showWarningMessage(message, { modal: true, detail }, "Start task")) ===
									"Start task",
							},
							confirmLaunch,
							delegate,
							true,
						)
					: undefined
			const started = await startEngineServer({
				controller,
				uiDirectory: path.join(context.extensionPath, "webview-ui", "build"),
				agentLauncher: launcher,
				agentTrustedSession: !!launcher && !confirmLaunch,
				agentDelegatedApprovals: !!launcher && delegate,
				agentDiscovery: launcher ? { workspace, host: "embedded" } : undefined,
			})
			if (!valid()) {
				await started.close()
				return
			}
			server = started
			if (!mcpOnly) await vscode.env.openExternal(vscode.Uri.parse(started.url + "/#token=" + started.token))
			if (started.agentToken) {
				void Promise.resolve(
					vscode.window.showInformationMessage("Skycode MCP access enabled.", "Copy MCP environment", "Stop"),
				)
					.then(async (action) => {
						if (server !== started) return
						if (action === "Copy MCP environment")
							await vscode.env.clipboard.writeText(
								JSON.stringify({
									SKYCODE_ENGINE_URL: started.websocketUrl,
									SKYCODE_AGENT_TOKEN: started.agentToken,
								}),
							)
						else if (action === "Stop") await requestStop()
					})
					.catch(() => {
						void vscode.window.showErrorMessage("Skycode MCP action failed.")
					})
			}
		} catch {
			await stop()
			void vscode.window.showErrorMessage("Skycode Engine API could not start.")
		} finally {
			starting = false
		}
	}
	context.subscriptions.push(
		vscode.commands.registerCommand("skycode.engine.openBrowser", () => open()),
		vscode.commands.registerCommand("skycode.engine.connect", () => open(true)),
		vscode.commands.registerCommand("skycode.engine.stop", requestStop),
		vscode.commands.registerCommand("skycode.engine.setLaunchApproval", setLaunchApproval),
		vscode.commands.registerCommand("skycode.engine.setAutoConnect", (value: unknown) => setPolicy("autoConnect", value)),
		vscode.commands.registerCommand("skycode.engine.setDelegation", (value: unknown) => setPolicy("delegate", value)),
		vscode.workspace.onDidChangeWorkspaceFolders(() => {
			void stop()
		}),
		{
			dispose: () => {
				void stop()
			},
		},
	)
	return { isBusy, stop, status, autoStart: () => open(true, true) }
}
