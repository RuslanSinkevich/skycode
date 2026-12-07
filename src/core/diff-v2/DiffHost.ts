import { stat } from "node:fs/promises"
import { nodeTaskEditorHost, type TaskEditorHost } from "@/hosts/task-editor-host"
import { Logger } from "@/shared/services/Logger"
import type { DiffStateStorage, DiffStore } from "./storage/DiffStore"

export interface DiffContext {
	readonly workspaceState: DiffStateStorage
	readonly globalStorageUri: { readonly fsPath: string }
}
export interface DiffDisposable { dispose(): void }
export interface DiffDocumentChange {
	range: { start: { line: number }; end: { line: number } }
	text: string
}
export interface DiffActions {
	acceptChange(id: string): Promise<void>
	rejectChange(id: string): Promise<void>
	acceptAllForFile(file: string): Promise<void>
	rejectAllForFile(file: string): Promise<void>
	clearAll(): Promise<void>
	openBaselineDiff(file: string): Promise<boolean>
	baselineContent(file: string): string | undefined
	onManualEdit(file: string, changes: readonly DiffDocumentChange[]): Promise<void>
}
export interface DiffGitRepository {
	rootUri: { fsPath: string }
	state: { HEAD?: { commit?: string }; onDidChange(listener: () => void): DiffDisposable }
	onDidCommit?(listener: () => void): DiffDisposable
	diffBetween(from: string, to: string): Promise<Array<{ uri?: { fsPath: string }; originalUri?: { fsPath: string }; renameUri?: { fsPath: string } }>>
}
export interface DiffGitApi {
	repositories: DiffGitRepository[]
	onDidOpenRepository?(listener: (repo: DiffGitRepository) => void): DiffDisposable
}
export interface DiffHost extends DiffDisposable {
	readonly editor: TaskEditorHost
	initialize(store: DiffStore, actions: DiffActions, clearOnStartup: boolean): Promise<void>
	setPendingContext(pending: boolean): void
	showInformation(message: string): void
	statFile(file: string): Promise<{ size: number }>
	openBaselineDiff(file: string, baseline: string, exists: boolean): Promise<boolean>
	closeBaselineDiffTabs(file: string): Promise<void>
	closeFileTabs(file: string): Promise<void>
	refreshFile(file: string): Promise<void>
	clearForFile(file: string): void
	removeZonesForHunk(id: string): void
	clearAll(): void
	suspend(): void
	flush(): Promise<void>
	nextHunk(): Promise<void>
	prevHunk(): Promise<void>
	acceptCurrent(): Promise<void>
	rejectCurrent(): Promise<void>
	onDidSaveDocument(listener: (file: string) => void | Promise<void>): DiffDisposable
	onExtensionsChanged(listener: () => void): DiffDisposable
	getGitApi(): Promise<DiffGitApi | undefined>
}

/** No editor UI in the Node host. Pending hunks remain in the shared DiffStore. */
export function createNodeDiffHost(): DiffHost {
	const noop = () => {}
	const asyncNoop = async () => {}
	const emptySubscription = () => ({ dispose: noop })
	return {
		editor: nodeTaskEditorHost,
		initialize: asyncNoop,
		setPendingContext: noop,
		showInformation: (message) => Logger.log(message),
		statFile: (file) => stat(file),
		openBaselineDiff: async () => false,
		closeBaselineDiffTabs: asyncNoop,
		closeFileTabs: asyncNoop,
		refreshFile: asyncNoop,
		clearForFile: noop,
		removeZonesForHunk: noop,
		clearAll: noop,
		suspend: noop,
		flush: asyncNoop,
		nextHunk: asyncNoop,
		prevHunk: asyncNoop,
		acceptCurrent: asyncNoop,
		rejectCurrent: asyncNoop,
		onDidSaveDocument: emptySubscription,
		onExtensionsChanged: emptySubscription,
		getGitApi: async () => undefined,
		dispose: noop,
	}
}
