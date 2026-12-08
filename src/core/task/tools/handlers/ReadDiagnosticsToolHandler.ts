import * as path from "path"
import type { ToolUse } from "@core/assistant-message"
import { SkycodeDefaultTool } from "@/shared/tools"
import { HostProvider } from "@/hosts/host-provider"
import { t } from "@/i18n/backend-i18n"
import { diagnosticsToProblemsString } from "@/integrations/diagnostics"
import { DiagnosticSeverity, FileDiagnostics } from "@/shared/proto/index.skycode"
import type { ToolResponse } from "../../index"
import type { IFullyManagedTool } from "../ToolExecutorCoordinator"
import type { TaskConfig } from "../types/TaskConfig"
import type { StronglyTypedUIHelpers } from "../types/UIHelpers"

/**
 * ReadDiagnosticsToolHandler - reads linter/compiler errors from VS Code
 * 
 * This is a read-only tool that auto-approves (no user confirmation needed).
 * Similar to Cursor's ReadLints tool.
 * 
 * Parameters:
 * - paths (optional): Array of file/directory paths to filter diagnostics
 *                     If not provided, returns diagnostics for all files
 */
export class ReadDiagnosticsToolHandler implements IFullyManagedTool {
	readonly name = SkycodeDefaultTool.READ_DIAGNOSTICS

	getDescription(block: ToolUse): string {
		const paths = block.params.paths
		if (paths) {
			return `[${block.name} for '${paths}']`
		}
		return `[${block.name} for all files]`
	}

	async handlePartialBlock(block: ToolUse, uiHelpers: StronglyTypedUIHelpers): Promise<void> {
		const paths = block.params.paths || "all files"
		const partialMessage = JSON.stringify({
			tool: "readDiagnostics",
			paths,
			content: "",
		})
		
		// Auto-approve - just show as "say" (no ask)
		await uiHelpers.removeLastPartialMessageIfExistsWithType("ask", "tool")
		await uiHelpers.say("tool", partialMessage, undefined, undefined, block.partial)
	}

	async execute(config: TaskConfig, block: ToolUse): Promise<ToolResponse> {
		config.taskState.consecutiveMistakeCount = 0

		const host = HostProvider.get().hostBridge
		const pathsParam = block.params.paths
		const observe = (code: "unavailable" | "snapshot-empty" | "snapshot-problems" | "snapshot-failed") =>
			config.taskState.toolDiagnostics.record("diagnostics", code, { tool: this.name, request: config.taskState.apiRequestCount })
		const publish = async (result: string, uiContent = result): Promise<string> => {
			await config.callbacks.removeLastPartialMessageIfExistsWithType("ask", "tool")
			await config.callbacks.say("tool", JSON.stringify({ tool: "readDiagnostics", paths: pathsParam || "all files", content: uiContent }), undefined, undefined, false)
			return result
		}
		if (host.diagnosticsSource !== "editor") {
			observe("unavailable")
			return publish(
				"Diagnostics unavailable: this host has no connected editor diagnostics provider. No compiler, linter or tests were run. Do not repeat this tool expecting a different result. Use a permitted project validation command if allowed, or report verification as not performed.",
				t("task.diagnosticsUnavailable"),
			)
		}
		let fileDiagnostics: FileDiagnostics[]
		try {
			const response = await host.workspaceClient.getDiagnostics({})
			if (!Array.isArray(response?.fileDiagnostics)) throw new Error("Invalid diagnostics response")
			fileDiagnostics = response.fileDiagnostics
		} catch {
			observe("snapshot-failed")
			return publish(
				"Diagnostics unavailable: the editor diagnostics request failed. No successful verification was performed. Use a permitted project check, or report the verification limitation.",
				t("task.diagnosticsFailed"),
			)
		}

		// Filter by paths if specified
		if (pathsParam) {
			const pathsList = this.parsePathsParam(pathsParam)
			if (pathsList.length > 0) {
				fileDiagnostics = this.filterByPaths(fileDiagnostics, pathsList, config.cwd)
			}
		}

		// Filter only errors and warnings (skip hints and info)
		const severities = [DiagnosticSeverity.DIAGNOSTIC_ERROR, DiagnosticSeverity.DIAGNOSTIC_WARNING]
		
		// Convert to readable string
		const problemsString = await diagnosticsToProblemsString(fileDiagnostics, severities)

		if (!problemsString || problemsString.trim() === "") {
			observe("snapshot-empty")
			return publish(
				"No errors or warnings in the current editor diagnostics snapshot for the requested scope. This does not establish that a compiler, linter or tests ran, or that all files were analyzed.",
				t("task.diagnosticsSnapshotEmpty"),
			)
		}
		observe("snapshot-problems")
		const errorCount = this.countBySeverity(fileDiagnostics, DiagnosticSeverity.DIAGNOSTIC_ERROR)
		const warningCount = this.countBySeverity(fileDiagnostics, DiagnosticSeverity.DIAGNOSTIC_WARNING)
		return publish(
			`Editor diagnostics snapshot: ${errorCount} error(s), ${warningCount} warning(s). No new build or tests were run.\n\n${problemsString}`,
			t("task.diagnosticsSnapshotProblems", { errors: errorCount, warnings: warningCount }) + "\n\n" + problemsString,
		)
	}

	/**
	 * Parse paths parameter - can be comma-separated or JSON array
	 */
	private parsePathsParam(pathsParam: string): string[] {
		// Try JSON array first
		try {
			const parsed = JSON.parse(pathsParam)
			if (Array.isArray(parsed)) {
				return parsed.map(p => String(p).trim()).filter(p => p.length > 0)
			}
		} catch {
			// Not JSON, try comma-separated
		}
		
		// Comma-separated
		return pathsParam.split(",").map(p => p.trim()).filter(p => p.length > 0)
	}

	/**
	 * Filter diagnostics by paths (file or directory)
	 */
	private filterByPaths(diagnostics: FileDiagnostics[], paths: string[], cwd: string): FileDiagnostics[] {
		return diagnostics.filter(fd => {
			const filePath = fd.filePath
			return paths.some(p => {
				// Resolve to absolute path
				const absPath = path.isAbsolute(p) ? p : path.resolve(cwd, p)
				// Check if file matches path or is inside directory
				const normalizedFilePath = path.normalize(filePath).toLowerCase()
				const normalizedAbsPath = path.normalize(absPath).toLowerCase()
				
				return normalizedFilePath === normalizedAbsPath || 
				       normalizedFilePath.startsWith(normalizedAbsPath + path.sep)
			})
		})
	}

	/**
	 * Count diagnostics by severity
	 */
	private countBySeverity(diagnostics: FileDiagnostics[], severity: DiagnosticSeverity): number {
		let count = 0
		for (const fd of diagnostics) {
			count += fd.diagnostics.filter(d => d.severity === severity).length
		}
		return count
	}
}
