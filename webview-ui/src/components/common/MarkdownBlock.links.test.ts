import { describe, expect, it } from "vitest"
import { fileHrefToPath, tableElementToMarkdown } from "./MarkdownBlock"

describe("fileHrefToPath", () => {
	it("относительный путь, кириллица и %-кодировка", () => {
		expect(fileHrefToPath("docs/tasks/ревью-архитектуры-develop.md")).toBe("docs/tasks/ревью-архитектуры-develop.md")
		expect(fileHrefToPath("docs/%D1%80%D0%B5%D0%B2%D1%8C%D1%8E.md")).toBe("docs/ревью.md")
	})

	it("file:// на Windows и Linux", () => {
		expect(fileHrefToPath("file:///C:/Users/Admin/a.md")).toBe("C:/Users/Admin/a.md")
		expect(fileHrefToPath("file:///home/user/a.md")).toBe("/home/user/a.md")
	})

	it("номер строки из #L42 и :42", () => {
		expect(fileHrefToPath("src/a.ts#L42")).toBe("src/a.ts:42")
		expect(fileHrefToPath("src/a.ts#L10-L20")).toBe("src/a.ts:10")
		expect(fileHrefToPath("src/a.ts:42")).toBe("src/a.ts:42")
	})

	it("сайты, почта и якоря — не файлы", () => {
		expect(fileHrefToPath("https://example.com/a.md")).toBeNull()
		expect(fileHrefToPath("mailto:a@b.c")).toBeNull()
		expect(fileHrefToPath("#section")).toBeNull()
		expect(fileHrefToPath(undefined)).toBeNull()
	})
})

describe("tableElementToMarkdown", () => {
	it("собирает markdown из ячеек и экранирует |", () => {
		const table = document.createElement("table")
		table.innerHTML = "<thead><tr><th>Пункт</th><th>Статус</th></tr></thead><tbody><tr><td>a | b</td><td>ok</td></tr></tbody>"
		expect(tableElementToMarkdown(table)).toBe("| Пункт | Статус |\n| --- | --- |\n| a \\| b | ok |")
	})
})
