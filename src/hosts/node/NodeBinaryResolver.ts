import { access, stat } from "node:fs/promises"
import { constants } from "node:fs"
import path from "node:path"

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
	const candidates = [
		path.join(extensionDirectory, "vendor", "ripgrep", process.platform + "-" + process.arch, executable),
		...pathEntries.map((item) => path.join(item, executable)),
	]
	for (const root of roots) {
		for (const modules of ["node_modules", "node_modules.asar.unpacked"]) {
			for (const directory of [
				"@vscode/ripgrep/bin",
				"vscode-ripgrep/bin",
				"@vscode/ripgrep-universal/bin/" + process.platform + "-" + process.arch,
			])
				candidates.push(path.join(root, modules, directory, executable))
		}
	}
	for (const candidate of candidates) if (await valid(candidate)) return candidate
	throw new Error("Ripgrep binary unavailable; install ripgrep or specify --ripgrep PATH")
}
