import { access, readdir, stat } from "node:fs/promises"
import { constants, type Dirent } from "node:fs"
import path from "node:path"

/** Commit-hash folder of a VS Code release (microsoft/vscode#318691). */
const releaseDirectoryName = /^[0-9a-f]{7,40}$/i

/** No shell invocation; never implicitly execute a binary from the project directory. */
export async function resolveNodeBinary(name: string, extensionDirectory: string, explicit?: string): Promise<string> {
	if (name !== "rg" && name !== "rg.exe") throw new Error("Unsupported standalone binary")
	const executable = process.platform === "win32" ? "rg.exe" : "rg"
	const valid = async (candidate: string) => {
		try {
			if (!(await stat(candidate)).isFile()) return false
			await access(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK)
			return true
		} catch {
			return false
		}
	}
	if (explicit) {
		const candidate = path.resolve(explicit)
		if (await valid(candidate)) return candidate
		throw new Error("Explicit ripgrep binary unavailable")
	}
	const pathEntries = (process.env.PATH ?? "")
		.split(path.delimiter)
		.map((item) => item.replace(/^"|"$/g, ""))
		.filter((item) => path.isAbsolute(item))
	// A VS Code install outside the default locations is still reachable: its bin folder is on PATH and holds the
	// launcher, while the bundled ripgrep sits in ../resources/app. Candidates are stat-checked, nothing is executed.
	const launcher = process.platform === "win32" ? "code.cmd" : "code"
	const discovered: string[] = []
	for (const entry of new Set(pathEntries)) {
		if (await valid(path.join(entry, launcher))) {
			const appRoot = path.resolve(entry, "..", "resources", "app")
			if (!discovered.includes(appRoot)) discovered.push(appRoot)
		}
	}
	const roots = [
		extensionDirectory,
		...discovered,
		...[
			process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Microsoft VS Code", "resources", "app"),
			process.env.ProgramFiles && path.join(process.env.ProgramFiles, "Microsoft VS Code", "resources", "app"),
			process.env.ProgramW6432 && path.join(process.env.ProgramW6432, "Microsoft VS Code", "resources", "app"),
			process.env["ProgramFiles(x86)"] &&
				path.join(process.env["ProgramFiles(x86)"], "Microsoft VS Code", "resources", "app"),
			process.platform === "darwin" && "/Applications/Visual Studio Code.app/Contents/Resources/app",
			process.platform === "linux" && "/usr/share/code/resources/app",
			process.platform === "linux" && "/opt/visual-studio-code/resources/app",
		].filter((item): item is string => typeof item === "string"),
	]
	// VS Code 1.122+ nests the app under a commit-hash folder: <install>/resources/app/<hash>/resources/app.
	// Only direct children of a known install root and of its resources/app are listed — no recursion, no disk or workspace scan.
	const nested: string[] = []
	for (const root of roots) {
		if (path.basename(root) !== "app" || path.basename(path.dirname(root)) !== "resources") continue
		for (const candidate of await releaseRoots(root)) if (!nested.includes(candidate)) nested.push(candidate)
	}
	const candidates = [
		path.join(extensionDirectory, "vendor", "ripgrep", process.platform + "-" + process.arch, executable),
		...pathEntries.map((item) => path.join(item, executable)),
	]
	const appendCandidates = (root: string) => {
		for (const modules of ["node_modules", "node_modules.asar.unpacked"]) {
			for (const directory of [
				"@vscode/ripgrep/bin",
				"vscode-ripgrep/bin",
				"@vscode/ripgrep/bin/" + process.platform + "-" + process.arch,
				"@vscode/ripgrep-universal/bin/" + process.platform + "-" + process.arch,
			])
				candidates.push(path.join(root, modules, directory, executable))
		}
	}
	// Known layouts first, nested release folders last, so existing resolutions keep their priority.
	for (const root of roots) appendCandidates(root)
	for (const root of nested) appendCandidates(root)
	for (const candidate of candidates) if (await valid(candidate)) return candidate
	throw new Error("Ripgrep binary unavailable; install ripgrep or specify --ripgrep PATH")
}

/** Candidate app roots from a release-hash directory; unreadable directories are skipped. */
async function releaseRoots(root: string): Promise<string[]> {
	const found: string[] = []
	for (const base of [path.resolve(root, "..", ".."), root]) {
		let entries: Dirent[]
		try {
			entries = await readdir(base, { withFileTypes: true })
		} catch {
			continue
		}
		for (const entry of entries) {
			if (!entry.isDirectory() || !releaseDirectoryName.test(entry.name)) continue
			const release = path.join(base, entry.name)
			found.push(release, path.join(release, "resources", "app"))
		}
	}
	return found
}
