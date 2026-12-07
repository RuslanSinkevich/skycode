import path from "node:path"
import { parseArgs } from "node:util"
import { createInterface } from "node:readline/promises"
import { createVscodeExternalAgent } from "@/services/external-access/VscodeExternalAgent"
import { startStandaloneEngine } from "./StandaloneEngine"
import { workspaceIdentity } from "./EnginePairing"
import { authorizeManagedWorkspace, isManagedWorkspace, revokeManagedWorkspace, startManagedEngine, stopManagedEngine, managedEngineStatus, localUiUrl, recordManagedLaunchFailure, managedEngineDiagnostics } from "./EngineManager"
import { startManagerUi } from "./EngineManagerUi"
import { startEngineServer } from "./EngineWebSocketServer"

async function main() {
	const args = parseArgs({
		allowPositionals: true,
		options: {
			port: { type: "string", default: "0" },
			"data-dir": { type: "string" },
			"extension-dir": { type: "string" },
			ripgrep: { type: "string" },
			help: { type: "boolean" },
			"external-agent": { type: "boolean" },
			"trusted-session": { type: "boolean" },
			"memory-only": { type: "boolean" },
			"managed": { type: "boolean" },
			"authorize-managed": { type: "boolean" },
			"revoke-managed": { type: "boolean" },
			"manager-start": { type: "boolean" },
			"manager-stop": { type: "boolean" },
			"manager-status": { type: "boolean" },
			"manager-diagnostics": { type: "boolean" },
			"manager-ui": { type: "boolean" },
			"show-ui": { type: "boolean" },
		},
	})
	if (args.values.help || args.positionals.length !== 1) {
		process.stderr.write("Usage: node dist/engine.js <workspace> [--port 0] [--data-dir PATH] [--extension-dir PATH] [--ripgrep PATH] [--external-agent] [--trusted-session] [--memory-only]\nManagement: node dist/engine.js <workspace> [--authorize-managed | --revoke-managed | --manager-start | --manager-stop | --manager-status | --manager-diagnostics | --manager-ui | --show-ui]\n")
		if (!args.values.help) process.exitCode = 1
		return
	}
	const workspace = args.positionals[0]
	const actions = ["authorize-managed", "revoke-managed", "manager-start", "manager-stop", "manager-status", "manager-diagnostics", "manager-ui", "show-ui"] as const
	const selected = actions.filter(action => args.values[action])
	if (selected.length > 1 || (selected.length && args.values.managed)) throw new Error("Select one Engine management action")
	if (selected.length) {
		switch (selected[0]) {
			case "authorize-managed": {
				if (!process.stdin.isTTY) throw new Error("Workspace authorization requires an interactive local terminal")
				const prompt = createInterface({ input: process.stdin, output: process.stderr })
				try {
					const { workspace: canonicalWorkspace } = await workspaceIdentity(workspace)
					const answer = await prompt.question("Permanently allow external agent launches and idle Engine start/stop for workspace: " + canonicalWorkspace + "\nExisting local tool and auto-approval settings still apply. Not a sandbox. Revoke locally when no longer needed.\nType yes to authorize: ")
					if (answer.trim() !== "yes") throw new Error("Workspace authorization declined")
					await authorizeManagedWorkspace(workspace)
					process.stdout.write("Workspace authorized.\n")
				} finally { prompt.close() }
				return
			}
			case "revoke-managed":
				if (!process.stdin.isTTY) throw new Error("Revocation requires an interactive local terminal")
				await revokeManagedWorkspace(workspace)
				process.stdout.write("Workspace grant revoked.\n")
				return
			case "manager-start": process.stdout.write(JSON.stringify(await startManagedEngine(workspace)) + "\n"); return
			case "manager-stop": process.stdout.write(JSON.stringify(await stopManagedEngine(workspace)) + "\n"); return
			case "manager-status": process.stdout.write(JSON.stringify(await managedEngineStatus(workspace)) + "\n"); return
			case "manager-diagnostics": process.stdout.write(JSON.stringify(await managedEngineDiagnostics(workspace)) + "\n"); return
			case "manager-ui": {
				if (!process.stdin.isTTY) throw new Error("Manager UI requires an interactive local terminal")
				const { workspace: canonicalWorkspace } = await workspaceIdentity(workspace)
				const panel = await startManagerUi(canonicalWorkspace)
				// The fragment is a local credential; print it only to this terminal, never to MCP.
				process.stdout.write("Skycode Manager (local only): " + panel.url + "\n")
				process.stdout.write("Press Ctrl+C to close this panel. The Engine keeps running.\n")
				await new Promise<void>(resolve => {
					process.once("SIGINT", () => resolve())
					process.once("SIGTERM", () => resolve())
				})
				await panel.close()
				return
			}
			case "show-ui":
				if (!process.stdin.isTTY) throw new Error("Browser URL is only available in a local interactive terminal")
				process.stdout.write(await localUiUrl(workspace) + "\n")
				return
		}
	}
	if (args.values.managed && (!args.values["external-agent"] || args.values["trusted-session"] || args.values["data-dir"] || args.values["memory-only"] || !(await isManagedWorkspace(workspace)))) throw new Error("Managed launch requires a locally authorized workspace and default persistent state")
	if (args.values["trusted-session"] && !args.values["external-agent"]) throw new Error("--trusted-session requires --external-agent")
	if (args.values["external-agent"] && !args.values.managed && !process.stdin.isTTY) throw new Error("External agent requires an interactive local terminal for launch consent")
	const port = Number(args.values.port)
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port")
	const extensionDirectory = path.resolve(args.values["extension-dir"] ?? path.join(__dirname, ".."))
	const engine = await startStandaloneEngine({
		workspace: args.positionals[0], extensionDirectory, dataDirectory: args.values["data-dir"], ripgrepPath: args.values.ripgrep, memoryOnly: args.values["memory-only"],
	})
	let stopping = false
	const input = args.values["external-agent"] && !args.values.managed ? createInterface({ input: process.stdin, output: process.stderr }) : undefined
	try {
		let trustedSession = !!args.values.managed
		if (input && args.values["trusted-session"]) {
			trustedSession = (await input.question("Trust external task launches until this Engine stops?\nWorkspace: " + engine.workspace + "\nRemote prompts can invoke tools under existing local auto-approval settings. Not a sandbox. No delegated terminal approvals.\nTrust session? [y/N] ")).trim().toLowerCase() === "y"
			if (!trustedSession) process.stderr.write("Trusted session declined; each task requires approval.\n")
		}
		const agentLauncher = args.values["external-agent"] ? createVscodeExternalAgent(engine.controller, engine.workspace, {
		workspaceMatches: () => !stopping,
		warn: (message) => process.stderr.write(message + "\n"),
		confirm: async (message, detail) => {
			try { return !!input && !stopping && (await input.question(message + "\n" + detail + "\nApprove? [y/N] ")).trim().toLowerCase() === "y" }
			catch { return false }
		},
	}, !trustedSession, false, true) : undefined
		let managedStop: (() => void) | undefined
		let pendingStop = false
		const server = await startEngineServer({ controller: engine.controller, port, uiDirectory: path.join(extensionDirectory, "webview-ui", "build"), agentLauncher, agentTrustedSession: trustedSession, managedShutdown: args.values.managed ? () => { if (managedStop) managedStop(); else pendingStop = true } : undefined, agentDiscovery: agentLauncher ? { workspace: engine.workspace, host: "standalone" } : undefined })
		const stop = async () => {
			if (stopping) return
			stopping = true
			input?.close()
			try { await server.close() } finally { await engine.close() }
		}
		const shutdown = () => { void stop().catch((error) => { process.stderr.write(String(error) + "\n"); process.exitCode = 1 }) }
		managedStop = shutdown
		if (pendingStop) shutdown()
		process.once("SIGINT", shutdown)
		process.once("SIGTERM", shutdown)
		// The fragment is not transmitted in HTTP requests. Treat this URL as a local credential.
		if (!args.values.managed) {
			process.stdout.write("Skycode Engine: " + server.url + "/#token=" + server.token + "\n")
			if (server.agentToken) process.stdout.write("MCP adapter environment: " + JSON.stringify({ SKYCODE_ENGINE_URL: server.websocketUrl, SKYCODE_AGENT_TOKEN: server.agentToken }) + "\n")
		}
	} catch (error) {
		input?.close()
		await engine.close()
		throw error
	}
}
void main().catch(async (error) => {
	if (process.env.SKYCODE_LAUNCH_ID && process.argv[2]) await recordManagedLaunchFailure(process.argv[2], error).catch(() => {})
	process.stderr.write(String(error) + "\n")
	process.exitCode = 1
})
