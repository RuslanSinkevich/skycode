import { writeFile } from "node:fs/promises"
import * as vscode from "vscode"
import type { TaskEditorHost } from "../task-editor-host"

export const vscodeTaskEditorHost: TaskEditorHost = {
	getOpenDocumentText(filePath) {
		return vscode.workspace.textDocuments
			.find((document) => document.uri.fsPath.toLowerCase() === filePath.toLowerCase())
			?.getText()
	},
	async readDocumentText(filePath) {
		return (await vscode.workspace.openTextDocument(filePath)).getText()
	},
	async writeDocumentText(filePath, content, deferSave) {
		const uri = vscode.Uri.file(filePath)
		const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath.toLowerCase() === uri.fsPath.toLowerCase())
		if (!doc) {
			await writeFile(filePath, content, "utf8")
			return false
		}
		const edit = new vscode.WorkspaceEdit()
		edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), content)
		if (!(await vscode.workspace.applyEdit(edit))) {
			throw new Error("Editor rejected file edit: " + filePath)
		}
		if (deferSave) {
			return true
		}
		if (!(await doc.save())) {
			throw new Error("Editor failed to save: " + filePath)
		}
		return false
	},
	async replaceDocumentRange(filePath, start, end, content) {
		const uri = vscode.Uri.file(filePath)
		const edit = new vscode.WorkspaceEdit()
		edit.replace(
			uri,
			new vscode.Range(new vscode.Position(start.line, start.character), new vscode.Position(end.line, end.character)),
			content,
		)
		if (!(await vscode.workspace.applyEdit(edit))) {
			throw new Error("Editor rejected range edit: " + filePath)
		}
		const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath.toLowerCase() === uri.fsPath.toLowerCase())
		if (doc && !(await doc.save())) {
			throw new Error("Editor failed to save: " + filePath)
		}
	},
	async saveOpenDocumentIfDirty(filePath) {
		const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath.toLowerCase() === filePath.toLowerCase())
		if (doc?.isDirty && !(await doc.save())) {
			throw new Error("Editor failed to save: " + filePath)
		}
	},
	async findSimilarFiles(baseName, _cwd) {
		const cts = new vscode.CancellationTokenSource()
		const timer = setTimeout(() => cts.cancel(), 3000)
		try {
			const found = await vscode.workspace.findFiles(
				`**/${baseName}`,
				"{**/node_modules/**,**/bin/**,**/obj/**,**/.git/**}",
				5,
				cts.token,
			)
			return found.map((uri) => vscode.workspace.asRelativePath(uri, false))
		} finally {
			clearTimeout(timer)
			cts.dispose()
		}
	},
	async readFile(filePath) {
		return vscode.workspace.fs.readFile(vscode.Uri.file(filePath))
	},
	async writeFile(filePath, content) {
		await vscode.workspace.fs.writeFile(vscode.Uri.file(filePath), content)
	},
	async createDirectory(directory) {
		await vscode.workspace.fs.createDirectory(vscode.Uri.file(directory))
	},
	async deleteFile(filePath) {
		await vscode.workspace.fs.delete(vscode.Uri.file(filePath))
	},
	async showNotebook(filePath) {
		try {
			const document = await vscode.workspace.openNotebookDocument(vscode.Uri.file(filePath))
			await vscode.window.showNotebookDocument(document)
		} catch {
			const document = await vscode.workspace.openTextDocument(filePath)
			await vscode.window.showTextDocument(document)
		}
	},
	listUserTerminals() {
		return vscode.window.terminals
			.filter((terminal) => {
				const creationOptions = terminal.creationOptions as vscode.TerminalOptions | undefined
				return !creationOptions?.env?.SKYCODE_ACTIVE
			})
			.map((terminal) => ({
				name: terminal.name || "Terminal",
				cwd: (terminal as vscode.Terminal & { shellIntegration?: { cwd?: vscode.Uri } }).shellIntegration?.cwd?.fsPath,
			}))
	},
}
