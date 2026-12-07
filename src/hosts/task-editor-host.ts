import { randomUUID } from "node:crypto"
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import path from "node:path"

export interface EditorTextPosition {
	line: number
	character: number
}

/** Editor operations used by the task loop. Paths are already resolved by the caller. */
export interface TaskEditorHost {
	getOpenDocumentText(filePath: string): string | undefined
	readDocumentText(filePath: string): Promise<string>
	/** Returns true when an editor buffer still needs to be saved. */
	writeDocumentText(filePath: string, content: string, deferSave?: boolean): Promise<boolean>
	replaceDocumentRange(filePath: string, start: EditorTextPosition, end: EditorTextPosition, content: string): Promise<void>
	saveOpenDocumentIfDirty(filePath: string): Promise<void>
	findSimilarFiles(baseName: string, cwd: string): Promise<string[]>
	readFile(filePath: string): Promise<Uint8Array>
	writeFile(filePath: string, content: Uint8Array): Promise<void>
	createDirectory(directory: string): Promise<void>
	deleteFile(filePath: string): Promise<void>
	showNotebook(filePath: string): Promise<void>
	listUserTerminals(): ReadonlyArray<{ name: string; cwd?: string }>
}

/** Compute a UTF-16 position as used by the VS Code document model. */
function textOffset(text: string, position: EditorTextPosition): number {
	const breaks = [...text.matchAll(/\r\n|\n|\r/g)]
	if (position.line >= breaks.length + 1) {
		return text.length
	}
	const start = position.line === 0 ? 0 : breaks[position.line - 1].index! + breaks[position.line - 1][0].length
	const end = position.line < breaks.length ? breaks[position.line].index! : text.length
	return Math.min(start + Math.max(0, position.character), end)
}

/** Preserve BOM, EOL and permissions when applying a text edit to a real file. */
async function editLocalDocument(filePath: string, edit: (text: string, eol: string) => string): Promise<void> {
	const stat = await lstat(filePath)
	if (!stat.isFile() || stat.nlink !== 1) {
		throw new Error("Refusing to replace a non-regular or multiply linked file: " + filePath)
	}
	const original = await readFile(filePath)
	const text = new TextDecoder("utf-8", { fatal: true }).decode(original)
	const bom = original.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))
		? Buffer.from([0xef, 0xbb, 0xbf])
		: Buffer.alloc(0)
	const eol = text.match(/\r\n|\n|\r/)?.[0] ?? "\n"
	const next = Buffer.concat([bom, Buffer.from(edit(text, eol), "utf8")])
	if (next.equals(original)) {
		return
	}
	const temporary = path.join(path.dirname(filePath), "." + path.basename(filePath) + ".skycode-" + randomUUID())
	let created = false
	try {
		await writeFile(temporary, next, { flag: "wx", mode: stat.mode & 0o777 })
		created = true
		const current = await lstat(filePath)
		if (
			!current.isFile() ||
			current.ino !== stat.ino ||
			current.dev !== stat.dev ||
			current.nlink !== 1 ||
			!(await readFile(filePath)).equals(original)
		) {
			throw new Error("File changed during edit: " + filePath)
		}
		await rename(temporary, filePath)
	} finally {
		if (created) {
			await unlink(temporary).catch(() => {})
		}
	}
}

const skippedDirectories = new Set(["node_modules", "bin", "obj", ".git"])

/** Local filesystem implementation. No IDE buffers, notebook UI or user terminals exist here. */
export const nodeTaskEditorHost: TaskEditorHost = {
	getOpenDocumentText: () => undefined,
	async readDocumentText(filePath) {
		// Fail rather than silently replace invalid UTF-8 while preparing an edit.
		return new TextDecoder("utf-8", { fatal: true }).decode(await readFile(filePath))
	},
	async writeDocumentText(filePath, content) {
		await editLocalDocument(filePath, (_text, eol) => content.replace(/\r\n|\n|\r/g, eol))
		return false
	},
	async replaceDocumentRange(filePath, start, end, content) {
		await editLocalDocument(filePath, (text, eol) => {
			const from = textOffset(text, start)
			const to = textOffset(text, end)
			if (from > to) {
				throw new Error("Invalid document range")
			}
			return text.slice(0, from) + content.replace(/\r\n|\n|\r/g, eol) + text.slice(to)
		})
	},
	async saveOpenDocumentIfDirty() {},
	async findSimilarFiles(baseName, cwd) {
		const deadline = Date.now() + 3000
		const directories = [path.resolve(cwd)]
		const found: string[] = []
		let visited = 0
		while (directories.length && found.length < 5 && Date.now() < deadline && visited++ < 2000) {
			const directory = directories.pop()!
			const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
			for (const entry of entries) {
				if (Date.now() >= deadline || found.length >= 5) {
					break
				}
				const fullPath = path.join(directory, entry.name)
				if (entry.isDirectory() && !skippedDirectories.has(entry.name) && directories.length < 2000) {
					directories.push(fullPath)
				} else if (entry.isFile() && entry.name === baseName) {
					found.push(path.relative(cwd, fullPath))
				}
			}
		}
		return found
	},
	readFile: (filePath) => readFile(filePath),
	writeFile: (filePath, content) => writeFile(filePath, content),
	async createDirectory(directory) {
		await mkdir(directory, { recursive: true })
	},
	deleteFile: (filePath) => unlink(filePath),
	async showNotebook() {
		// Opening an editor is presentation only; the notebook has already been written.
	},
	listUserTerminals: () => [],
}
