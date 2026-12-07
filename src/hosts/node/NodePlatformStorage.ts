import { execFile } from "node:child_process"
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"
import { realpath, stat } from "node:fs/promises"
import path from "node:path"

export interface PlatformProtection {
	encrypt(value: string, key: string): Promise<string>
	decrypt(value: string, key: string): Promise<string>
}

function run(exe: string, args: string[], input = ""): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = execFile(
			exe,
			args,
			{ windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
			(error, stdout) => {
				if (error)
					reject(
						new Error(
							"OS credential storage unavailable; unlock or configure your local keyring, or select memory-only mode explicitly",
						),
					)
				else resolve(stdout.trim())
			},
		)
		child.stdin?.on("error", () => {})
		child.stdin?.end(input)
	})
}

async function dpapi(value: string, decrypt: boolean, scope: string, name: string): Promise<string> {
	const entropy = createHash("sha256")
		.update(scope + "\0" + name)
		.digest("base64")
	const script = [
		"$ErrorActionPreference = 'Stop'",
		"Add-Type -AssemblyName System.Security",
		"$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())",
		"$entropy = [Convert]::FromBase64String('" + entropy + "')",
		"$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser",
		"$result = [Security.Cryptography.ProtectedData]::" + (decrypt ? "Unprotect" : "Protect") + "($bytes, $entropy, $scope)",
		"[Console]::Out.Write([Convert]::ToBase64String($result))",
	].join("\n")
	const exe = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	const result = await run(
		exe,
		["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
		value,
	)
	if (!/^[A-Za-z0-9+/]*={0,2}$/.test(result)) throw new Error("Invalid OS protection response")
	return result
}

function aesProtection(master: Buffer, scope: string): PlatformProtection {
	const aad = (key: string) => Buffer.from("skycode:v1:" + scope + ":" + key)
	return {
		async encrypt(value, key) {
			const iv = randomBytes(12)
			const cipher = createCipheriv("aes-256-gcm", master, iv)
			cipher.setAAD(aad(key))
			const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()])
			return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64")
		},
		async decrypt(value, key) {
			const bytes = Buffer.from(value, "base64")
			if (bytes.length < 28) throw new Error("Invalid protected state")
			const decipher = createDecipheriv("aes-256-gcm", master, bytes.subarray(0, 12))
			decipher.setAAD(aad(key))
			decipher.setAuthTag(bytes.subarray(12, 28))
			return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8")
		},
	}
}

/** Native OS protection. No unencrypted disk fallback and no secret values in argv. */
export async function openPlatformProtection(directory: string): Promise<PlatformProtection> {
	const physical = await realpath(directory)
	const scope = createHash("sha256")
		.update(process.platform === "win32" ? physical.toLowerCase() : physical)
		.digest("hex")
	if (process.platform === "win32") {
		return {
			encrypt: (value, key) => dpapi(Buffer.from(value, "utf8").toString("base64"), false, scope, key),
			decrypt: async (value, key) => Buffer.from(await dpapi(value, true, scope, key), "base64").toString("utf8"),
		}
	}
	const service = "org.skycode.engine.v1"
	let lookup: () => Promise<string>
	let store: (value: string) => Promise<string>
	if (process.platform === "linux") {
		const attrs = ["service", service, "account", scope]
		lookup = () => run("secret-tool", ["lookup", ...attrs])
		store = (value) => run("secret-tool", ["store", "--label=Skycode Engine", ...attrs], value)
	} else if (process.platform === "darwin") {
		lookup = () => run("/usr/bin/security", ["find-generic-password", "-s", service, "-a", scope, "-w"])
		// All input tokens are fixed or hex/base64. Interactive stdin avoids argv exposure.
		store = (value) =>
			run("/usr/bin/security", ["-i"], "add-generic-password -U -s " + service + " -a " + scope + " -w " + value + "\n")
	} else {
		throw new Error("No OS credential protection for this platform; use memory-only mode")
	}
	let master: string
	try {
		master = await lookup()
	} catch {
		// Never replace a missing or inaccessible key when encrypted data may exist.
		const exists = await stat(path.join(directory, "protected.json")).then(
			() => true,
			(error) => {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
				throw error
			},
		)
		if (exists) throw new Error("Cannot unlock existing Skycode protected state; restore the original OS keyring")
		const generated = randomBytes(32).toString("base64")
		await store(generated)
		master = await lookup()
		if (master !== generated) throw new Error("OS credential storage verification failed")
	}
	if (!/^[A-Za-z0-9+/]{43}=$/.test(master)) throw new Error("Invalid Skycode keyring entry")
	return aesProtection(Buffer.from(master, "base64"), scope)
}
