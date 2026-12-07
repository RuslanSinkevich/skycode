import { describe, it } from "mocha"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import path from "node:path"
import os from "node:os"
import { build } from "esbuild"

describe("Standalone engine (real Node process)", () => {
	it("starts the shared controller without the VS Code module or test mock", async function () {
		this.timeout(90000)
		const root = await mkdtemp(path.join(os.tmpdir(), "skycode-standalone-"))
		const workspace = path.join(root, "workspace")
		await mkdir(workspace)
		const bundle = path.join(root, "engine.cjs")
		try {
			const result = await build({
				metafile: true,
				entryPoints: ["src/engine/StandaloneEngine.ts"],
				outfile: bundle,
				bundle: true,
				platform: "node",
				format: "cjs",
				tsconfig: "tsconfig.json",
				external: ["vscode", "onnxruntime-node"],
				define: { "import.meta.url": "_importMetaUrl" },
				banner: { js: "const _importMetaUrl=require('url').pathToFileURL(__filename)" },
				logLevel: "silent",
			})
			const editorImports = Object.entries(result.metafile!.inputs).filter(([, input]) => input.imports.some((item) => item.path === "vscode")).map(([file]) => file)
			const inputs = result.metafile!.inputs
			const paths = new Map<string, string[]>()
			const queue = ["src/engine/StandaloneEngine.ts"]
			paths.set(queue[0], queue.slice())
			for (let i = 0; i < queue.length; i++) {
				for (const item of inputs[queue[i]]?.imports ?? []) {
					if (item.external || paths.has(item.path)) continue
					paths.set(item.path, [...paths.get(queue[i])!, item.path])
					queue.push(item.path)
				}
			}
			assert.deepEqual(editorImports.map(file => paths.get(file)?.join(" -> ") ?? file), [], "Standalone bundle must not include editor modules")
			const code = [
				"const Module=require('module'); const original=Module._load;",
				"Module._load=function(id,...args){if(id==='vscode')throw new Error('VS Code runtime dependency');return original.call(this,id,...args)};",
				"const {startStandaloneEngine}=require(process.argv[1]);",
				"(async()=>{const engine=await startStandaloneEngine({workspace:process.argv[2],dataDirectory:process.argv[3],extensionDirectory:process.cwd(),log:(s)=>console.error(s)}); console.log('STARTED');",
				"try {const state=await engine.controller.getStateToPostToWebview(); if(!state || !state.version)throw Error('No engine state'); console.log('STANDALONE_READY');}",
				"finally {await engine.close();console.log('CLOSED')}})().catch(e=>{console.error(e);process.exitCode=1})",
			].join("\n")
			const { stdout } = await promisify(execFile)(process.execPath, ["-e", code, bundle, workspace, path.join(root, "data")], { timeout: 20000, maxBuffer: 1024 * 1024 }).catch(error => { throw new Error(String(error) + "\nstdout: " + error.stdout + "\nstderr: " + error.stderr) })
			assert.match(stdout, /STANDALONE_READY/)
		} finally {
			await rm(root, { recursive: true, force: true })
		}
	})
})
