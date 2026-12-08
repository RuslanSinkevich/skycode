// One-time local migration; not imported by the Engine.
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import yaml from "js-yaml"

const args = process.argv.slice(2)
const apply = args.includes("--apply")
const paths = args.filter(arg => arg !== "--apply")
if (paths.length > 1 || paths.some(arg => arg.startsWith("--"))) throw new Error("Usage: node scripts/migrate-skycode-rules.mjs [rules-directory] [--apply]")
const root = path.resolve(paths[0] ?? path.join(os.homedir(), "Documents", "Skycode", "Rules"))

function splitGlobs(value) {
	if (Array.isArray(value)) {
		if (!value.length || value.some(item => typeof item !== "string" || !item.trim())) throw new Error("Invalid glob array")
		return value.map(item => item.trim())
	}
	if (typeof value !== "string" || !value.trim()) throw new Error("Invalid globs")
	const result = []
	let start = 0, depth = 0
	for (let i = 0; i < value.length; i++) {
		const c = value[i]
		if (c === "{") depth++
		else if (c === "}") depth--
		else if (c === "," && depth === 0) { result.push(value.slice(start, i).trim()); start = i + 1 }
		if (depth < 0) throw new Error("Unbalanced glob braces")
	}
	if (depth !== 0) throw new Error("Unbalanced glob braces")
	result.push(value.slice(start).trim())
	if (result.some(item => !item)) throw new Error("Empty glob")
	return result
}

function migrate(source) {
	const bom = source.startsWith("\uFEFF") ? "\uFEFF" : ""
	const text = source.slice(bom.length)
	const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/)
	if (!match) return null
	const data = yaml.load(match[1])
	if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Expected YAML mapping")
	const has = key => Object.hasOwn(data, key)
	if (!has("globs") && !has("alwaysApply")) return null
	if (has("alwaysApply") && typeof data.alwaysApply !== "boolean") throw new Error("Invalid alwaysApply")
	if (has("globs")) {
		if (data.alwaysApply === true) throw new Error("Ambiguous alwaysApply:true with globs")
		const native = splitGlobs(data.globs)
		if (has("paths") && JSON.stringify(data.paths) !== JSON.stringify(native)) throw new Error("Conflicting paths and globs")
		data.paths = native
	} else if (data.alwaysApply === false && !has("paths") && !has("workspace")) {
		throw new Error("alwaysApply:false without scope; choose paths or workspace manually")
	}
	delete data.globs
	delete data.alwaysApply
	const newline = match[0].includes("\r\n") ? "\r\n" : "\n"
	const header = yaml.dump(data, { lineWidth: -1, noRefs: true, quotingType: '"', forceQuotes: true }).trimEnd().replace(/\n/g, newline)
	return bom + "---" + newline + header + newline + "---" + text.slice(match[0].length)
}

async function walk(dir) {
	const result = []
	for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name)
		if (entry.isDirectory()) result.push(...await walk(file))
		else if (entry.isFile() && /\.(md|mdc)$/i.test(entry.name)) result.push(file)
	}
	return result.sort()
}

const changes = []
for (const file of await walk(root)) {
	const source = await fs.readFile(file, "utf8")
	let next
	try { next = migrate(source) } catch (err) { throw new Error(path.relative(root, file) + ": " + err.message) }
	if (next !== null && next !== source) changes.push({ file, source, next })
}
for (const change of changes) console.log("Convert: " + path.relative(root, change.file))
console.log(changes.length + " rule headers to convert. Rule bodies are unchanged.")
if (!apply) console.log("Preview only. Add --apply to back up and convert.")
else if (changes.length) {
	const backup = path.join(path.dirname(root), path.basename(root) + "-backup-" + new Date().toISOString().replace(/[:.]/g, "-"))
	await fs.cp(root, backup, { recursive: true, errorOnExist: true, force: false })
	console.log("Backup: " + backup)
	// Check all inputs before any write, then check each file again before replacing it.
	for (const change of changes) if (await fs.readFile(change.file, "utf8") !== change.source) throw new Error("Rule changed during migration: " + change.file)
	for (const change of changes) {
		if (await fs.readFile(change.file, "utf8") !== change.source) throw new Error("Rule changed during migration: " + change.file)
		await fs.writeFile(change.file, change.next, "utf8")
	}
	console.log("Migration completed.")
}
