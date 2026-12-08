import { execFile } from "node:child_process"
import * as path from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)

/** Read the committed blob, never the index or the working tree. No shell, hooks, or writes. */
export async function readCommittedContent(file: string): Promise<string | undefined> {
	try {
		const { stdout } = await exec("git", ["--no-optional-locks", "cat-file", "blob", "HEAD:./" + path.basename(file)], {
			cwd: path.dirname(file),
			encoding: "utf8",
			timeout: 3000,
			maxBuffer: 4 * 1024 * 1024,
			windowsHide: true,
		})
		return stdout
	} catch {
		// Missing Git, untracked file, unborn HEAD, or timeout: never infer approval.
		return undefined
	}
}
