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
	return patterns.find((pattern) => matchesCommandPattern(simple, pattern) || matchesCommandPattern(command.trim(), pattern))
}
