import path from "node:path"
import * as vscode from "vscode"
import { HunkDecorations } from "@/core/diff-v2/ui/HunkDecorations"
import { KeyboardNavigation } from "@/core/diff-v2/ui/KeyboardNavigation"
import type { DiffActions, DiffGitApi, DiffHost } from "@/core/diff-v2/DiffHost"
import type { DiffStore } from "@/core/diff-v2/storage/DiffStore"
import { t } from "@/i18n/backend-i18n"
import { vscodeTaskEditorHost } from "./VscodeTaskEditorHost"

const BASELINE_SCHEME = "skycode-base"

export class VscodeDiffHost implements DiffHost {
	readonly editor = vscodeTaskEditorHost
	private readonly renderer = new HunkDecorations()
	private keyboardNav?: KeyboardNavigation
	private store?: DiffStore
	private readonly disposables: vscode.Disposable[] = []

	async initialize(store: DiffStore, actions: DiffActions, clearOnStartup: boolean): Promise<void> {
		this.store = store
		this.renderer.initialize(store)
		this.keyboardNav = new KeyboardNavigation(store)
		this.keyboardNav.registerCommands()
		this.disposables.push(
			vscode.commands.registerCommand("skycode.diff.accept", (id: string) => actions.acceptChange(id)),
			vscode.commands.registerCommand("skycode.diff.reject", (id: string) => actions.rejectChange(id)),
			vscode.commands.registerCommand("skycode.diff.acceptAllInFile", async () => {
				const file = vscode.window.activeTextEditor?.document.uri.fsPath
				if (file) await actions.acceptAllForFile(file)
			}),
			vscode.commands.registerCommand("skycode.diff.rejectAllInFile", async () => {
				const file = vscode.window.activeTextEditor?.document.uri.fsPath
				if (file) await actions.rejectAllForFile(file)
			}),
			vscode.commands.registerCommand("skycode.diff.clearAll", async () => {
				await actions.clearAll()
				this.showInformation(t("diff.allCleared"))
			}),
			vscode.workspace.registerTextDocumentContentProvider(BASELINE_SCHEME, {
				provideTextDocumentContent: (uri) => actions.baselineContent(uri.query) ?? "",
			}),
			vscode.commands.registerCommand("skycode.diff.openBaselineDiff", async (file?: string) => {
				const target = file ?? vscode.window.activeTextEditor?.document.uri.fsPath
				if (target && !(await actions.openBaselineDiff(target))) this.showInformation(t("diff.noPendingForFile"))
			}),
			vscode.workspace.onDidChangeTextDocument(async (event) => {
				const editor = vscode.window.activeTextEditor
				if (editor?.document === event.document)
					await actions.onManualEdit(editor.document.uri.fsPath, event.contentChanges)
			}),
			vscode.window.onDidChangeVisibleTextEditors(async (editors) => {
				for (const editor of editors) {
					for (const hunk of store.getPendingHunksByFile(editor.document.uri.fsPath)) {
						if (!this.renderer.hasZonesFor(hunk.id)) await this.renderer.createZonesForHunk(editor, hunk)
					}
				}
			}),
		)
		if (!clearOnStartup) {
			for (const editor of vscode.window.visibleTextEditors) {
				for (const hunk of store.getPendingHunksByFile(editor.document.uri.fsPath)) {
					await this.renderer.createZonesForHunk(editor, hunk)
				}
			}
		}
	}

	setPendingContext(pending: boolean): void {
		void vscode.commands.executeCommand("setContext", "skycode.hasPendingHunks", pending)
	}
	showInformation(message: string): void {
		void vscode.window.showInformationMessage(message)
	}
	async statFile(file: string) {
		return vscode.workspace.fs.stat(vscode.Uri.file(file))
	}

	async openBaselineDiff(file: string, baseline: string, exists: boolean): Promise<boolean> {
		const name = path.basename(file)
		const baseUri = vscode.Uri.from({ scheme: BASELINE_SCHEME, path: "/" + name, query: file })
		const fileUri = vscode.Uri.file(file)
		if (!exists) await vscode.window.showTextDocument(baseUri, { preview: true })
		else if (baseline.length === 0) await vscode.window.showTextDocument(fileUri, { preview: true })
		else
			await vscode.commands.executeCommand("vscode.diff", baseUri, fileUri, t("diff.baselineDiffTitle", { file: name }), {
				preview: true,
			})
		return true
	}
	async closeBaselineDiffTabs(file: string): Promise<void> {
		const key = path.resolve(file).toLowerCase()
		const tabs: vscode.Tab[] = []
		let wasActive = false
		for (const group of vscode.window.tabGroups.all) {
			for (const tab of group.tabs) {
				const input = tab.input
				if (
					input instanceof vscode.TabInputTextDiff &&
					input.original.scheme === BASELINE_SCHEME &&
					path.resolve(input.modified.fsPath).toLowerCase() === key
				) {
					tabs.push(tab)
					wasActive ||= tab.isActive
				}
			}
		}
		if (!tabs.length) return
		await vscode.window.tabGroups.close(tabs, true)
		if (
			wasActive &&
			(await this.statFile(file).then(
				() => true,
				() => false,
			))
		) {
			await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false })
		}
	}
	async closeFileTabs(file: string): Promise<void> {
		for (const group of vscode.window.tabGroups.all) {
			for (const tab of group.tabs) {
				if (tab.input instanceof vscode.TabInputText && tab.input.uri.fsPath.toLowerCase() === file.toLowerCase()) {
					await vscode.window.tabGroups.close(tab)
				}
			}
		}
	}
	async refreshFile(file: string): Promise<void> {
		const editor = vscode.window.visibleTextEditors.find((e) => e.document.uri.fsPath.toLowerCase() === file.toLowerCase())
		if (!editor) return
		for (const hunk of this.store?.getPendingHunksByFile(file) ?? []) {
			if (!this.renderer.hasZonesFor(hunk.id)) await this.renderer.createZonesForHunk(editor, hunk)
		}
	}
	clearForFile(file: string): void {
		this.renderer.clearForFile(file)
	}
	removeZonesForHunk(id: string): void {
		this.renderer.removeZonesForHunk(id)
	}
	clearAll(): void {
		this.renderer.clearAll()
	}
	suspend(): void {
		this.renderer.suspend()
	}
	async flush(): Promise<void> {
		await this.renderer.flush()
	}
	async nextHunk(): Promise<void> {
		await this.keyboardNav?.nextHunk()
	}
	async prevHunk(): Promise<void> {
		await this.keyboardNav?.prevHunk()
	}
	async acceptCurrent(): Promise<void> {
		await this.keyboardNav?.acceptCurrent()
	}
	async rejectCurrent(): Promise<void> {
		await this.keyboardNav?.rejectCurrent()
	}
	onDidSaveDocument(listener: (file: string) => void | Promise<void>) {
		return vscode.workspace.onDidSaveTextDocument((doc) => listener(doc.uri.fsPath))
	}
	onExtensionsChanged(listener: () => void) {
		return typeof vscode.extensions?.onDidChange === "function" ? vscode.extensions.onDidChange(listener) : { dispose() {} }
	}
	async getGitApi(): Promise<DiffGitApi | undefined> {
		const extension = vscode.extensions.getExtension<{ getAPI(version: number): DiffGitApi }>("vscode.git")
		if (!extension) return undefined
		const exports = extension.isActive ? extension.exports : await extension.activate()
		return exports?.getAPI?.(1)
	}
	dispose(): void {
		this.renderer.dispose()
		this.keyboardNav?.dispose()
		for (const disposable of this.disposables.splice(0)) disposable.dispose()
		this.store = undefined
	}
}
