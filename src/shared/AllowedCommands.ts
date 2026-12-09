import type { AutoApprovalSettings } from "./AutoApprovalSettings"

/**
 * [SKYCODE] Commands that run without asking, out of the box.
 *
 * Everything here only reads state: no writes, no network, no package
 * installs, no branch or history rewriting. `git branch` is listed bare (and
 * with `-a`) on purpose — `git branch *` would also match `git branch -D`,
 * which deletes a branch.
 *
 * Wildcards are safe here because {@link findAllowedCommandPattern} refuses to
 * auto-approve a command that chains or redirects (`&&`, `|`, `>`, `$(`, …)
 * even when a saved pattern contains that syntax.
 */
const READ_ONLY_PROBES = [
	"curl.exe --version",
	"git --version",
	"node --version",
	"node -v",
	"node.exe --version",
	"npm --version",
	"npm -v",
	"npx --version",
	"pnpm --version",
	"pnpm -v",
	"yarn --version",
	"python --version",
	"python -V",
	"python3 --version",
	"python3 -V",
	"python.exe --version",
	"pip --version",
	"pip3 --version",
	"dotnet --version",
	"dotnet --info",
	"dotnet --list-sdks",
	"dotnet --list-runtimes",
	"java -version",
	"java --version",
	"javac -version",
	"rustc --version",
	"cargo --version",
	"go version",
	"docker --version",
	"docker compose version",
	"rg --version",
	"tsc --version",
	"tsc -v",
	"pwsh --version"
]

export const DEFAULT_ALLOWED_COMMAND_PATTERNS: string[] = [
	// git — inspection only
	"git status",
	"git status *",
	"git diff",
	"git diff *",
	"git log",
	"git log *",
	"git show *",
	"git branch",
	"git branch -a",
	"git remote -v",
	"git rev-parse *",
	"git stash list",
	// filesystem — listing only
	"ls",
	"ls *",
	"dir",
	"pwd",
	// toolchain probes
	"node --version",
	"node -v",
	"npm --version",
	"npm -v",
	"npm ls",
	"npm ls *",
	"npm run",
	"git --version",
	"python --version",
	"python3 --version",
	"tsc --version",
	"where *",
	"which *",
	...READ_ONLY_PROBES.filter(probe => !["git --version", "node --version", "node -v", "npm --version", "npm -v", "python --version", "python3 --version", "tsc --version"].includes(probe)),
	"git branch --show-current",
	"git branch -r",
	"git ls-files",
	"git ls-files *",
	"git ls-tree *",
	"git describe",
	"git describe *",
	"Get-Location",
	"Get-ChildItem",
	"Get-ChildItem *",
	"Get-Item *",
	"Get-Content *",
	"Test-Path *",
	"Resolve-Path *",
]

/**
 * Shell syntax that turns one command into several, or sends output somewhere:
 * `a && b`, `a | b`, `a > file`, `$(a)`, backticks, `a; b`.
 */
// Accept only literal words and quoted paths. Unknown shell syntax requires review.
const SIMPLE_COMMAND = /^[A-Za-z][\w.-]*(?:[ \t]+(?:[\w./:@=,+\\-]+|"[\w ./@:,+\\-]+"|'[\w ./@:,+\\-]+'))*$/
const CONTROL_WORD = /^(?:if|else|switch|for|foreach|while|do|until|function|try|catch|return|call|start|exec|source)(?:\s|$)/i

export function simpleCommand(command: string): string | undefined {
	const simple = command.trim().replace(/[ \t]+2>&1$/, "")
	return SIMPLE_COMMAND.test(simple) && !CONTROL_WORD.test(simple) ? simple : undefined
}

/**
 * Narrow exceptions and high-risk command families shared by the classifier
 * and the built-in whitelist. This is not a shell sandbox.
 */
export function restrictedCommandSafety(command: string): "safe" | "unsafe" | undefined {
	const normalized = command.trim().replace(/[ \t]+/g, " ")
	if (READ_ONLY_PROBES.includes(normalized)) return "safe"
	const [rawProgram, ...args] = normalized.split(" ")
	const program = rawProgram.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "")
	const rest = args.join(" ")
	const lowerRest = rest.toLowerCase()

	// These programs can evaluate arbitrary code, even with literal arguments.
	if (["node", "python", "python3", "py", "bash", "sh", "zsh", "fish", "cmd", "powershell", "pwsh",
		"xargs", "awk", "gawk", "tee", "npx", "perl", "ruby", "wscript", "cscript", "mshta",
		"invoke-expression", "iex", "invoke-command", "start-process", "saps", "start", "invoke-webrequest", "iwr",
		"invoke-restmethod", "irm", "remove-item", "set-content", "add-content", "clear-content", "out-file",
		"new-item", "move-item", "copy-item", "rename-item", "set-item", "clear-item", "remove-itemproperty",
		"set-itemproperty", "new-itemproperty", "stop-process", "stop-service", "start-service", "restart-service",
		"ri", "rd", "erase", "sc", "ac", "ni", "mi", "cpi", "rni", "si", "sp", "ipconfig", "reg",
		"curl", "wget"].includes(program)) return "unsafe"

	if (program === "env" && args.length) return "unsafe"
	if (program === "date" && args.length) return "unsafe"
	if (["ip", "ifconfig"].includes(program) && !/^(?:|(?:addr|address|link|route)(?: show)?|show)$/.test(lowerRest)) return "unsafe"
	if (program === "sort" && args.some(arg => /^-o|^--output(?:=|$)/.test(arg))) return "unsafe"
	if (program === "rg" && args.some(arg => /^--(?:pre|pre-glob|hostname-bin)(?:=|$)/.test(arg))) return "unsafe"
	if (program === "find" && args.some(arg => /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(arg))) return "unsafe"
	if (program === "sed" && !/^s\/[\w.-]+\/[\w.-]*\/[gIp]* [\w./:\\-]+$/.test(rest)) return "unsafe"

	if (program === "git") {
		const [sub, ...flags] = args
		const tail = flags.join(" ")
		if (flags.some(arg => /^--(?:output|ext-diff|textconv|open-files-in-pager|exec|upload-pack|receive-pack)(?:=|$)/i.test(arg))) return "unsafe"
		switch (sub?.toLowerCase()) {
			case "branch":
				if (!/^(?:|(?:-a|-r|-v|-vv|--all|--remotes|--verbose|--list|--show-current)(?: (?:-a|-r|-v|-vv|--all|--remotes|--verbose|--list|--show-current))*)$/.test(tail)) return "unsafe"
				return undefined
			case "tag":
				return /^(?:|-l|--list)$/.test(tail) ? undefined : "unsafe"
			case "remote":
				return /^(?:|-v|--verbose)$/.test(tail) ? undefined : "unsafe"
			case "stash":
				return /^list(?:$| )/.test(tail) ? undefined : "unsafe"
			case "reflog":
				return /^(?:|show(?: .*)?)$/.test(tail) ? undefined : "unsafe"
			case "config":
				return /^(?:--list|--get [\w.-]+|--get-all [\w.-]+)$/.test(tail) ? undefined : "unsafe"
			default:
				return ["status", "log", "diff", "show", "ls-files", "ls-tree", "blame", "shortlog", "name-rev", "for-each-ref", "rev-parse", "describe"].includes(sub?.toLowerCase()) ? undefined : "unsafe"
		}
	}

	if (program === "npm") {
		if (/^(?:run|version)$/.test(rest)) return "safe"
		// Keep existing exact project test/lint workflows; other scripts need approval.
		if (/^(?:test|run (?:test|lint|check|typecheck|type-check))$/.test(rest)) return undefined
		if (/^(?:list|ls|view|info|show|outdated|help|root|prefix|bin|whoami)(?:$| )/.test(rest)) return undefined
		if (/^config (?:list|get [\w.-]+)$/.test(rest)) return undefined
		return "unsafe"
	}
	if (program === "dotnet" && /^(?:exec|run|tool|nuget)(?:$| )/.test(lowerRest)) return "unsafe"

	// PowerShell read-only cmdlets: literal arguments only, selected options.
	if (program === "get-location") return args.length ? "unsafe" : "safe"
	if (["get-childitem", "get-item", "get-content", "test-path", "resolve-path"].includes(program)) {
		const simple = simpleCommand(command)
		if (!simple) return "unsafe"
		const tokens = simple.match(/"[^"]*"|'[^']*'|[^ \t]+/g)?.slice(1) ?? []
		let paths = 0
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i]
			const flag = token.toLowerCase()
			if (flag === "-path" || flag === "-literalpath") {
				if (!tokens[i + 1] || !isLocalReadPath(tokens[++i])) return "unsafe"
				paths++
			} else if (program === "get-childitem" && ["-name", "-force", "-file", "-directory"].includes(flag)) {
				continue
			} else if (program === "get-content" && ["-totalcount", "-tail"].includes(flag)) {
				if (!/^\d+$/.test(tokens[++i] ?? "")) return "unsafe"
			} else if (program === "test-path" && flag === "-pathtype") {
				if (!/^(leaf|container|any)$/i.test(tokens[++i] ?? "")) return "unsafe"
			} else if (isLocalReadPath(token)) {
				paths++
			} else {
				return "unsafe"
			}
		}
		return paths <= 1 && (paths === 1 || program === "get-childitem") ? "safe" : "unsafe"
	}
	return undefined
}

function isLocalReadPath(value: string): boolean {
	const literal = value.replace(/^(['"])(.*)\1$/, "$2")
	return !literal.startsWith("-") && !literal.startsWith("\\\\") && !literal.startsWith("//") &&
		/^(?:[A-Za-z]:[\\/])?[\w. /\\-]+$/.test(literal)
}

export function commandApprovalPrefix(command: string): string | undefined {
	const simple = simpleCommand(command)
	if (!simple) return undefined
	const [program, sub, script] = simple.split(/[ \t]+/)
	if (/^(test-path|pwd)$/i.test(program)) return program
	if (program === "npm" && sub === "run" && script && /^[\w][\w:.-]*$/.test(script)) {
		return [program, sub, script].join(" ")
	}
	return undefined
}

/**
 * Wildcard match for a whitelist pattern: `*` is any sequence, `?` is one
 * character, everything else is literal, and the whole command must match.
 */
export function matchesCommandPattern(command: string, pattern: string): boolean {
	const regex = new RegExp(
		"^" +
			pattern
				.replace(/[.+^${}()|[\]\\]/g, "\\$&")
				.replace(/\*/g, ".*")
				.replace(/\?/g, ".") +
			"$",
		"s",
	)
	return regex.test(command)
}

/**
 * The patterns actually in force: the built-in ones the user has not switched
 * off, plus the ones they added by hand.
 */
export function getEffectiveAllowedCommandPatterns(actions: AutoApprovalSettings["actions"]): string[] {
	const disabled = new Set(actions.disabledDefaultCommandPatterns ?? [])
	const defaults = DEFAULT_ALLOWED_COMMAND_PATTERNS.filter((pattern) => !disabled.has(pattern))
	return [...defaults, ...(actions.allowedCommandPatterns ?? [])]
}

/** Match only a single literal invocation, including for previously saved patterns. */
export function findAllowedCommandPattern(command: string, patterns: string[]): string | undefined {
	const simple = simpleCommand(command)
	if (!simple) return undefined
	const restricted = restrictedCommandSafety(simple)
	return patterns.find((pattern) =>
		(restricted !== "unsafe" || !DEFAULT_ALLOWED_COMMAND_PATTERNS.includes(pattern)) &&
		(matchesCommandPattern(simple, pattern) || matchesCommandPattern(command.trim(), pattern)))
}
