import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { build } from "esbuild"
import { describe, it } from "mocha"

describe("Managed standalone Engine (real Node process)", () => {
	it("starts and stops an authorized workspace through native MCP, independently of Bridge", async function () {
		this.timeout(120000)
		const root = await mkdtemp(path.join(os.tmpdir(), "skycode-manager-"))
		const home = path.join(root, "home")
		const workspace = path.join(root, "workspace")
		const extension = path.join(root, "extension")
		const dist = path.join(extension, "dist")
		await Promise.all([mkdir(home), mkdir(workspace), mkdir(dist, { recursive: true }), mkdir(path.join(extension, "webview-ui", "build"), { recursive: true })])
		await copyFile(path.join(process.cwd(), "package.json"), path.join(extension, "package.json"))
		const engine = path.join(dist, "engine.js")
		const adapter = path.join(dist, "engine-mcp.js")
		const manager = path.join(root, "manager.cjs")
		const opts = {
			bundle: true, platform: "node" as const, format: "cjs" as const,
			tsconfig: "tsconfig.json", external: ["vscode", "onnxruntime-node"],
			define: { "import.meta.url": "_importMetaUrl" },
			banner: { js: "const _importMetaUrl=require('url').pathToFileURL(__filename)" },
			logLevel: "silent" as const,
		}
		try {
			await Promise.all([
				build({ ...opts, entryPoints: ["src/engine/EngineCli.ts"], outfile: engine }),
				build({ ...opts, entryPoints: ["src/engine/mcp-cli.ts"], outfile: adapter }),
				build({ ...opts, entryPoints: ["src/engine/EngineManager.ts"], outfile: manager }),
			])
			const code = [
				"const assert=require('node:assert/strict'); const m=require(process.argv[1]); const workspace=process.argv[2]; const adapter=process.argv[3];",
				"const {Client}=require('@modelcontextprotocol/sdk/client/index.js');const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');",
				"(async()=>{const client=new Client({name:'manager-test',version:'1.0.0'});",
				"await client.connect(new StdioClientTransport({command:process.execPath,args:[adapter,'--workspace',workspace],env:process.env}));",
				"const call=async(name)=>client.callTool({name,arguments:{}});const invoke=async(name)=>{const r=await call(name);assert.ok(!r.isError,JSON.stringify(r));return JSON.parse(r.content[0].text)};",
				"try{assert.equal((await client.listTools()).tools.length,14);assert.equal((await invoke('get_engine_status')).granted,false);assert.equal((await call('start_engine')).isError,true);",
				"await m.authorizeManagedWorkspace(workspace);const started=await invoke('start_engine');assert.equal(started.running,true);assert.equal(started.managed,true);assert.equal(started.busy,false);assert.deepEqual(started.busyReasons,[]);assert.equal((await invoke('get_engine_status')).instanceId,started.instanceId);const load=started.llmLoad;assert.ok(load);assert.equal(load.activeRequests,0);assert.equal(load.activeEstimatedTokens,0);assert.equal(load.queuedRequests,0);assert.ok(load.tokenBudget>=16000);assert.ok(load.currentLimit>=1&&load.currentLimit<=load.maxLimit&&load.maxLimit<=3);",
				"assert.deepEqual(await invoke('list_sessions'),[]);assert.match(await m.localUiUrl(workspace),/^http:\\/\\/127\\.0\\.0\\.1:/);",
				"let previous=started.instanceId;let previousUi=new URL(await m.localUiUrl(workspace));const connectOwner=(url,token)=>new Promise((resolve,reject)=>{const socket=new WebSocket('ws://'+url.host+'/rpc',['skycode.v1','token.'+token]);socket.addEventListener('open',()=>resolve(socket),{once:true});socket.addEventListener('error',()=>reject(Error('Owner handshake rejected')),{once:true})});for(let i=0;i<5;i++){const stopped=await invoke('stop_engine');assert.equal(stopped.running,false);assert.equal((await client.listTools()).tools.length,14);assert.equal((await call('list_sessions')).isError,true);assert.equal((await invoke('get_engine_status')).running,false);await assert.rejects(m.localUiUrl(workspace),/No managed Engine/);const restarted=await invoke('start_engine');assert.notEqual(restarted.instanceId,previous);assert.equal(restarted.busy,false);assert.deepEqual(restarted.busyReasons,[]);assert.equal((await invoke('get_engine_status')).instanceId,restarted.instanceId);assert.deepEqual(await invoke('list_sessions'),[]);const fresh=new URL(await m.localUiUrl(workspace));assert.notEqual(fresh.hash,previousUi.hash);await assert.rejects(connectOwner(fresh,previousUi.hash.slice(7)),/Owner handshake rejected/);const owner=await connectOwner(fresh,fresh.hash.slice(7));assert.ok((await invoke('get_engine_status')).busyReasons.includes('owner-client'));const closed=new Promise(resolve=>owner.addEventListener('close',resolve,{once:true}));owner.close();await closed;for(let j=0;j<40&&(await invoke('get_engine_status')).busy;j++)await new Promise(r=>setTimeout(r,25));assert.equal((await invoke('get_engine_status')).busy,false);previousUi=fresh;previous=restarted.instanceId;}",
				"assert.equal((await invoke('stop_engine')).running,false);const journal=await invoke('get_engine_diagnostics');assert.ok(journal.entries.some(e=>e.category==='Engine started'));assert.ok(journal.entries.some(e=>e.category==='Engine stopped'));await m.revokeManagedWorkspace(workspace);assert.equal((await invoke('get_engine_status')).granted,false);",
				"console.log('MANAGED_READY');}finally{try{await m.stopManagedEngine(workspace)}finally{await client.close()}}})().catch(e=>{console.error(e);process.exitCode=1})",
			].join("\n")
			const { stdout } = await promisify(execFile)(process.execPath, ["-e", code, manager, workspace, adapter], {
				timeout: 90000, maxBuffer: 1024 * 1024, env: { ...process.env, HOME: home, USERPROFILE: home },
			}).catch(error => { throw new Error(String(error) + "\nstdout: " + error.stdout + "\nstderr: " + error.stderr) })
			assert.match(stdout, /MANAGED_READY/)
		} finally {
			await rm(root, { recursive: true, force: true })
		}
	})
})
