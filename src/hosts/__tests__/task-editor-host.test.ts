import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, it } from "mocha"
import { nodeTaskEditorHost as editor } from "../task-editor-host"

describe("Node task editor host", () => {
	let root: string

	beforeEach(async () => {
		root = await mkdtemp(path.join(os.tmpdir(), "skycode-task-editor-"))
	})

	afterEach(async () => {
		await rm(root, { recursive: true, force: true })
	})

	it("reads, creates, writes and deletes real files without editor APIs", async () => {
		const directory = path.join(root, "src")
		await editor.createDirectory(directory)
		const file = path.join(directory, "sample.txt")
		await editor.writeFile(file, Buffer.from("Привет\nhello", "utf8"))
		assert.equal(editor.getOpenDocumentText(file), undefined)
		assert.equal(await editor.readDocumentText(file), "Привет\nhello")
		assert.equal(Buffer.from(await editor.readFile(file)).toString("utf8"), "Привет\nhello")
		await editor.deleteFile(file)
		await assert.rejects(() => editor.readFile(file), { code: "ENOENT" })
	})

	it("does not treat invalid UTF-8 as editable text", async () => {
		const file = path.join(root, "binary")
		await editor.writeFile(file, Uint8Array.from([0xff, 0xfe, 0xfd]))
		await assert.rejects(() => editor.readDocumentText(file))
	})

	it("preserves UTF-8 BOM and CRLF when applying and reverting a range", async () => {
		const file = path.join(root, "windows.txt")
		const original = Buffer.from("\uFEFFfirst\r\nsecond\r\nthird", "utf8")
		await editor.writeFile(file, original)
		assert.equal(await editor.writeDocumentText(file, "first\nreplacement\nthird"), false)
		assert.equal(Buffer.from(await editor.readFile(file)).toString("utf8"), "\uFEFFfirst\r\nreplacement\r\nthird")
		await editor.replaceDocumentRange(file, { line: 1, character: 0 }, { line: 2, character: 0 }, "second\n")
		assert.deepEqual(Buffer.from(await editor.readFile(file)), original)
	})

	it("finds similar filenames within the workspace, excluding dependency and Git directories", async () => {
		for (const name of ["src", "node_modules", ".git"]) {
			const directory = path.join(root, name)
			await editor.createDirectory(directory)
			await editor.writeFile(path.join(directory, "sample.ts"), Buffer.from(""))
		}
		assert.deepEqual(await editor.findSimilarFiles("sample.ts", root), [path.join("src", "sample.ts")])
		assert.deepEqual(editor.listUserTerminals(), [])
	})
})
