import { SkycodeIgnoreController } from "@core/ignore/SkycodeIgnoreController"
import * as childProcess from "child_process"
import * as path from "path"
import * as readline from "readline"
import { Logger } from "@/shared/services/Logger"
import { getBinaryLocation } from "@/utils/fs"

/**
 * This file provides functionality to perform regex searches on files using ripgrep.
 * Inspired by: https://github.com/DiscreteTom/vscode-ripgrep-utils
 *
 * Key components:
 *   - execRipgrep: Executes the ripgrep command and returns the output.
 *   - regexSearchFiles: The main function that performs regex searches on files.
 *     - Parameters:
 *       - cwd: The current working directory (for relative path calculation)
 *       - directoryPath: The directory to search in
 *       - regex: The regular expression to search for (Rust regex syntax)
 *       - filePattern: Optional glob pattern to filter files (default '*')
 *     - Returns: A formatted string containing search results with context
 *
 * The search results include:
 *   - Relative file paths
 *   - 2 lines of context before and after each match
 *   - Matches formatted with pipe characters for easy reading
 *
 * Usage example:
 *   const results = await regexSearchFiles('/path/to/cwd', '/path/to/search', 'TODO:', '*.ts');
 */

interface SearchResult {
	filePath: string
	line: number
	column: number
	match: string
	beforeContext: string[]
	afterContext: string[]
}

const MAX_RESULTS = 300
const RG_MAX_COUNT = 500
const RG_THREADS = 4
const RG_TIMEOUT_MS = 45_000

function isLikelyLiteralPattern(pattern: string): boolean {
	// Treat patterns without common regex metacharacters as literals
	return !/[\\^$.|?*+()[\]{}]/.test(pattern)
}

export interface RipgrepRun {
	output: string
	/** Процесс не уложился в RG_TIMEOUT_MS. */
	timedOut: boolean
	/** Результат неполный: сработал лимит вывода, таймаут или rg завершился досрочно. */
	incomplete: boolean
	/** Явное предупреждение о досрочном завершении (exit code / сигнал). */
	warning?: string
}

interface RipgrepRunInput {
	output: string
	errorOutput: string
	/** Ошибка самого spawn (ENOENT и т. п.). */
	processError?: string
	/** null, если процесс убит сигналом. undefined — код неизвестен. */
	exitCode?: number | null
	signal?: string | null
	/** Мы остановили rg сами (таймаут/лимит) — это не авария. */
	stoppedIntentionally?: "timeout" | "limit"
}

/**
 * [SKYCODE] Чистая логика итога запуска rg: частичные результаты не выбрасываем.
 * exit 0/1 — норма (1 = нет совпадений). exit 2 / неожиданный сигнал — ошибка,
 * но если вывод есть, отдаём его с предупреждением о неполноте.
 */
export function resolveRipgrepRun(run: RipgrepRunInput): RipgrepRun {
	const { output, errorOutput, processError, exitCode, signal, stoppedIntentionally } = run
	const hasOutput = output.trim() !== ""
	const stderr = errorOutput.trim()
	const intentional = stoppedIntentionally !== undefined
	// Намеренный stop сам поднимает сигнал — его аварией не считаем.
	const abnormalExit = !intentional && ((exitCode !== undefined && exitCode !== null && exitCode !== 0 && exitCode !== 1) || signal != null)

	if (!hasOutput) {
		const detail = processError || stderr || (signal ? `ripgrep terminated by signal ${signal}` : undefined) || (typeof exitCode === "number" ? `ripgrep exited with code ${exitCode}` : undefined)
		if (processError || abnormalExit) {
			throw new Error(`ripgrep process error: ${detail}`)
		}
	} else if (processError || abnormalExit) {
		const status = signal ? `terminated by signal ${signal}` : `exited with code ${exitCode}`
		const detail = [processError || status, stderr].filter(Boolean).join(": ")
		return { output, timedOut: false, incomplete: true, warning: `ripgrep stopped early (${detail}) — results may be incomplete.` }
	}

	if (stoppedIntentionally === "timeout") {
		return { output, timedOut: true, incomplete: true }
	}
	if (stoppedIntentionally === "limit") {
		return { output, timedOut: false, incomplete: true }
	}
	return { output, timedOut: false, incomplete: false }
}

export function timeoutNote(): string {
	return `(Search stopped after ${RG_TIMEOUT_MS / 1000}s — results may be incomplete. The folder may be slow to read the first time; repeating the same search is usually fast, or narrow the path / file_pattern.)`
}

export function limitNote(): string {
	return `(Search stopped at the ${MAX_RESULTS}-result output limit — results are partial. Narrow the path / file_pattern or use a more specific pattern.)`
}

async function execRipgrep(args: string[]): Promise<RipgrepRun> {
	const binPath: string = await getBinaryLocation("rg")

	return new Promise((resolve, reject) => {
		const rgProcess = childProcess.spawn(binPath, args, { windowsHide: true })
		let settled = false
		// cross-platform alternative to head, which is ripgrep author's recommendation for limiting output.
		const rl = readline.createInterface({
			input: rgProcess.stdout,
			crlfDelay: Infinity, // treat \r\n as a single line break even if it's split across chunks. This ensures consistent behavior across different operating systems.
		})

		let output = ""
		let lineCount = 0
		const maxLines = MAX_RESULTS * 5 // limiting ripgrep output with max lines since there's no other way to limit results. it's okay that we're outputting as json, since we're parsing it line by line and ignore anything that's not part of a match. This assumes each result is at most 5 lines.
		let errorOutput = ""
		let exitCode: number | null = null
		let signal: string | null = null
		let stoppedIntentionally: "timeout" | "limit" | undefined
		let timeout: ReturnType<typeof setTimeout> | undefined
		let stopFallback: ReturnType<typeof setTimeout> | undefined

		const finish = (processError?: string) => {
			if (settled) { return }
			settled = true
			if (timeout) { clearTimeout(timeout) }
			if (stopFallback) { clearTimeout(stopFallback) }
			rl.close()
			try {
				resolve(resolveRipgrepRun({ output, errorOutput, processError, exitCode, signal, stoppedIntentionally }))
			} catch (e) {
				reject(e)
			}
		}

		const stop = (reason: "timeout" | "limit") => {
			stoppedIntentionally = reason
			rl.close()
			stopFallback = setTimeout(() => finish(), 1_000)
			rgProcess.kill()
		}

		rl.on("line", (line) => {
			if (lineCount < maxLines) {
				output += line + "\n"
				lineCount++
			} else if (!stoppedIntentionally) {
				// [SKYCODE] Лимит вывода: собранное сохраняем, процесс гасим и отмечаем неполноту.
				stop("limit")
			}
		})

		rgProcess.stderr.on("data", (data) => {
			errorOutput += data.toString()
		})

		// [SKYCODE] Таймаут только останавливает процесс: завершаем по close, чтобы увидеть exit code и stderr.
		// Если close не приходит после kill, stopFallback ограничивает ожидание.
		timeout = setTimeout(() => {
			if (settled || stoppedIntentionally) { return }
			stop("timeout")
		}, RG_TIMEOUT_MS)
		timeout.unref?.()

		// [SKYCODE] Единственная точка успеха — close процесса, а не rl.close(): иначе exit code не читается.
		rgProcess.on("close", (code, sig) => {
			exitCode = code ?? null
			signal = sig ?? null
			finish()
		})
		rgProcess.on("error", (error) => finish(error.message))
	})
}

export async function regexSearchFiles(
	cwd: string,
	directoryPath: string,
	regex: string,
	filePattern?: string,
	skycodeIgnoreController?: SkycodeIgnoreController,
): Promise<string> {
	const args = [
		"--json",
		"--max-count",
		String(RG_MAX_COUNT),
		"--threads",
		String(RG_THREADS),
		"-e",
		regex,
		"--glob",
		filePattern || "*",
		"--context",
		"1",
		directoryPath,
	]
	if (isLikelyLiteralPattern(regex)) {
		args.unshift("--fixed-strings")
	}

	let run: RipgrepRun
	try {
		run = await execRipgrep(args)
	} catch (error) {
		const cause = error instanceof Error ? error.message : String(error)
		throw Error(`Error calling ripgrep: ${cause}`, { cause: error })
	}
	const results: SearchResult[] = []
	let currentResult: Partial<SearchResult> | null = null

	run.output.split("\n").forEach((line) => {
		if (line) {
			try {
				const parsed = JSON.parse(line)
				if (parsed.type === "match") {
					if (currentResult) {
						results.push(currentResult as SearchResult)
					}
					currentResult = {
						filePath: parsed.data.path.text,
						line: parsed.data.line_number,
						column: parsed.data.submatches[0].start,
						match: parsed.data.lines.text,
						beforeContext: [],
						afterContext: [],
					}
				} else if (parsed.type === "context" && currentResult) {
					if (parsed.data.line_number < currentResult.line!) {
						currentResult.beforeContext!.push(parsed.data.lines.text)
					} else {
						currentResult.afterContext!.push(parsed.data.lines.text)
					}
				}
			} catch (error) {
				Logger.error("Error parsing ripgrep output:", error)
			}
		}
	})

	if (currentResult) {
		results.push(currentResult as SearchResult)
	}

	// Filter results using SkycodeIgnoreController if provided
	const filteredResults = skycodeIgnoreController
		? results.filter((result) => skycodeIgnoreController.validateAccess(result.filePath))
		: results

	const formatted = formatResults(filteredResults, cwd)
	// [SKYCODE] Неполный результат помечаем явно, а не отдаём как полный.
	const notes: string[] = []
	if (run.timedOut) { notes.push(timeoutNote()) } else if (run.incomplete && !run.warning) { notes.push(limitNote()) }
	if (run.warning) { notes.push(run.warning) }
	return notes.length > 0 ? `${formatted}\n\n${notes.join("\n")}` : formatted
}

const MAX_RIPGREP_MB = 0.25
const MAX_BYTE_SIZE = MAX_RIPGREP_MB * 1024 * 1024 // 0./25MB in bytes

export function formatResults(results: SearchResult[], cwd: string): string {
	const groupedResults: { [key: string]: SearchResult[] } = {}

	let output = ""
	if (results.length >= MAX_RESULTS) {
		output += `Showing first ${MAX_RESULTS} of ${MAX_RESULTS}+ results. Use a more specific search if necessary.\n\n`
	} else {
		output += `Found ${results.length === 1 ? "1 result" : `${results.length.toLocaleString()} results`}.\n\n`
	}

	// Group results by file name
	results.slice(0, MAX_RESULTS).forEach((result) => {
		const relativeFilePath = path.relative(cwd, result.filePath)
		if (!groupedResults[relativeFilePath]) {
			groupedResults[relativeFilePath] = []
		}
		groupedResults[relativeFilePath].push(result)
	})

	// Track byte size
	let byteSize = Buffer.byteLength(output, "utf8")
	let wasLimitReached = false

	for (const [filePath, fileResults] of Object.entries(groupedResults)) {
		// Check if adding this file's path would exceed the byte limit
		const filePathString = `${filePath.toPosix()}\n\u2502----\n`
		const filePathBytes = Buffer.byteLength(filePathString, "utf8")

		if (byteSize + filePathBytes >= MAX_BYTE_SIZE) {
			wasLimitReached = true
			break
		}

		output += filePathString
		byteSize += filePathBytes

		for (let resultIndex = 0; resultIndex < fileResults.length; resultIndex++) {
			const result = fileResults[resultIndex]
			const allLines = [...result.beforeContext, result.match, ...result.afterContext]
			// [SKYCODE] \u041d\u043e\u043c\u0435\u0440\u0430 \u0441\u0442\u0440\u043e\u043a, \u043a\u0430\u043a \u0432 read_file: \u043c\u043e\u0434\u0435\u043b\u044c \u0441\u0440\u0430\u0437\u0443 \u0447\u0438\u0442\u0430\u0435\u0442 \u043d\u0443\u0436\u043d\u044b\u0439 \u0434\u0438\u0430\u043f\u0430\u0437\u043e\u043d, \u0430 \u043d\u0435 \u0443\u0433\u0430\u0434\u044b\u0432\u0430\u0435\u0442
			const firstLine = result.line - result.beforeContext.length

			// Calculate bytes in all lines for this result
			let resultBytes = 0
			const resultLines: string[] = []

			for (const [lineIndex, line] of allLines.entries()) {
				const trimmedLine = line?.trimEnd() ?? ""
				const lineString = `\u2502${String(firstLine + lineIndex).padStart(6)}|${trimmedLine}\n`
				const lineBytes = Buffer.byteLength(lineString, "utf8")

				// Check if adding this line would exceed the byte limit
				if (byteSize + resultBytes + lineBytes >= MAX_BYTE_SIZE) {
					wasLimitReached = true
					break
				}

				resultLines.push(lineString)
				resultBytes += lineBytes
			}

			// If we hit the limit in the middle of processing lines, break out of the result loop
			if (wasLimitReached) {
				break
			}

			// Add all lines for this result to the output
			resultLines.forEach((line) => {
				output += line
			})
			byteSize += resultBytes

			// Add separator between results if needed
			if (resultIndex < fileResults.length - 1) {
				const separatorString = "\u2502----\n"
				const separatorBytes = Buffer.byteLength(separatorString, "utf8")

				if (byteSize + separatorBytes >= MAX_BYTE_SIZE) {
					wasLimitReached = true
					break
				}

				output += separatorString
				byteSize += separatorBytes
			}

			// Check if we've hit the byte limit
			if (byteSize >= MAX_BYTE_SIZE) {
				wasLimitReached = true
				break
			}
		}

		// If we hit the limit, break out of the file loop
		if (wasLimitReached) {
			break
		}

		const closingString = "\u2502----\n\n"
		const closingBytes = Buffer.byteLength(closingString, "utf8")

		if (byteSize + closingBytes >= MAX_BYTE_SIZE) {
			wasLimitReached = true
			break
		}

		output += closingString
		byteSize += closingBytes
	}

	// Add a message if we hit the byte limit
	if (wasLimitReached) {
		const truncationMessage = `\n[Results truncated due to exceeding the ${MAX_RIPGREP_MB}MB size limit. Please use a more specific search pattern.]`
		// Only add the message if it fits within the limit
		if (byteSize + Buffer.byteLength(truncationMessage, "utf8") < MAX_BYTE_SIZE) {
			output += truncationMessage
		}
	}

	return output.trim()
}
