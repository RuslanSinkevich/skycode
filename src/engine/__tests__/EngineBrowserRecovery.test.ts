import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { access, mkdir, mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { build } from "esbuild"
import { describe, it } from "mocha"

/** Optional real-browser integration: no downloads, user profile or external model calls. */
describe("Engine browser recovery (real Chromium and isolated Engine)", () => {
	it("rehydrates visible tabs after a socket break and reload without stopping or replaying an external job", async function () {
		this.timeout(90000)
		// Browser launch depends on the local desktop/OS policy. Keep this opt-in;
		// actual WebSocket recovery is covered unconditionally by EngineWebSocketServer.test.ts.
		if (process.env.SKYCODE_TEST_REAL_BROWSER !== "1") {
			this.skip()
			return
		}
		let detected: string | undefined
		try { detected = (await import("chrome-launcher")).Launcher.getFirstInstallation() } catch { /* No installed Chrome found. Do not download. */ }
		const candidates = [
			detected,
			process.env.PUPPETEER_EXECUTABLE_PATH,
			...["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"].flatMap(key => {
				const base = process.env[key]
				return base ? [path.join(base, "Google", "Chrome", "Application", "chrome.exe"), path.join(base, "Microsoft", "Edge", "Application", "msedge.exe")] : []
			}),
			...(process.platform === "win32" ? [
				path.join(os.homedir(), "AppData", "Local", "Google", "Chrome", "Application", "chrome.exe"),
				path.join(process.env.SystemDrive ?? "C:", "Program Files", "Google", "Chrome", "Application", "chrome.exe"),
				path.join(process.env.SystemDrive ?? "C:", "Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
			] : []),
			"/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		]
		let executable: string | undefined
		for (const candidate of candidates) {
			if (candidate && await access(candidate).then(() => true, () => false)) {
				executable = candidate
				break
			}
		}
		const ui = path.resolve("webview-ui/build")
		const builtUi = await access(path.join(ui, "assets", "index.js")).then(() => true, () => false)
		if (!executable || !builtUi) {
			console.log("Engine browser recovery skipped: Chromium installed=" + !!executable + ", built webview=" + builtUi)
			this.skip()
			return
		}
		const root = await mkdtemp(path.join(os.tmpdir(), "skycode-browser-recovery-"))
		try {
			const workspace = path.join(root, "workspace")
			await mkdir(workspace)
			const bundle = path.join(root, "server.cjs")
			await build({
				stdin: {
					contents: 'export { startStandaloneEngine } from "./src/engine/StandaloneEngine"; export { startEngineServer } from "./src/engine/EngineWebSocketServer";',
					resolveDir: process.cwd(),
					sourcefile: "engine-browser-test.ts",
				},
				outfile: bundle, bundle: true, platform: "node", format: "cjs", tsconfig: "tsconfig.json",
				external: ["vscode", "onnxruntime-node"], define: { "import.meta.url": "_importMetaUrl" },
				banner: { js: "const _importMetaUrl=require('url').pathToFileURL(__filename)" }, logLevel: "silent",
			})
			const script = [
				"const assert=require('node:assert/strict');const {randomUUID}=require('node:crypto');const puppeteer=require('puppeteer-core');const {startStandaloneEngine,startEngineServer}=require(process.argv[1]);",
				"const root=process.argv[2],workspace=process.argv[3],ui=process.argv[4],executablePath=process.argv[5];",
				"const pause=ms=>new Promise(r=>setTimeout(r,ms));const until=async fn=>{for(let i=0;i<120;i++){if(await fn())return;await pause(50)}throw Error('Condition not reached')};",
				"(async()=>{const engine=await startStandaloneEngine({workspace,dataDirectory:require('node:path').join(root,'data'),extensionDirectory:process.cwd(),memoryOnly:true,log:()=>{}});let server,browser,agent;let session,done=false,starts=0,cancels=0;",
				"try{server=await startEngineServer({controller:engine.controller,uiDirectory:ui,agentDiscovery:{workspace:engine.workspace,host:'standalone'},agentTrustedSession:true,agentLauncher:async()=>{starts++;const id='external_'+randomUUID();session=engine.controller.sessionManager.create(id);session.setPlaceholder({taskId:'fixture-task',title:'Recovery before'});await engine.controller.postStateToWebview();return {sessionId:id,taskId:'fixture-task',snapshot:()=>({status:done?'completed':'running',result:done?'fixture complete':undefined}),cancel:async()=>{cancels++},canContinue:()=>false,continue:async()=>undefined,close:async()=>{}}}});",
				"browser=await puppeteer.launch({executablePath,headless:true,timeout:10000,userDataDir:require('node:path').join(root,'browser'),args:['--disable-background-networking','--disable-sync','--no-first-run','--disable-default-apps']});",
				"const page=await browser.newPage();await page.setViewport({width:1100,height:850});await page.setRequestInterception(true);page.on('request',r=>{const url=r.url();void (url.startsWith(server.url+'/')||url.startsWith('data:')||url.startsWith('blob:')?r.continue():r.abort()).catch(()=>{})});",
				"await page.evaluateOnNewDocument(()=>{const Native=window.WebSocket;window.__recoverySockets=[];window.WebSocket=class extends Native{constructor(...args){super(...args);window.__recoverySockets.push(this)}}});",
				"await page.goto(server.url+'/#token='+server.token,{waitUntil:'domcontentloaded',timeout:15000});await page.waitForFunction(()=>document.querySelector('#root')?.childElementCount>0&&window.__recoverySockets.some(s=>s.readyState===1),{timeout:15000});",
				"agent=new WebSocket(server.websocketUrl,['skycode.v1','agent.'+server.agentToken]);await new Promise((resolve,reject)=>{agent.addEventListener('open',resolve,{once:true});agent.addEventListener('error',reject,{once:true})});",
				"const invoke=(action,args={})=>new Promise((resolve,reject)=>{const id=randomUUID();const timer=setTimeout(()=>{agent.removeEventListener('message',onMessage);reject(Error('Agent timeout'))},5000);function onMessage(e){const data=JSON.parse(e.data);if(data.id!==id)return;clearTimeout(timer);agent.removeEventListener('message',onMessage);data.error?reject(Error(data.error)):resolve(data.result)}agent.addEventListener('message',onMessage);agent.send(JSON.stringify({type:'agent_request',id,action,...args}))});",
				"const job=await invoke('start',{prompt:'isolated transport fixture'});await until(async()=>(await invoke('status',{jobId:job.id})).status==='running');await page.waitForSelector('[role=tab][title=\"Recovery before\"]',{visible:true,timeout:15000});",
				"await page.setOfflineMode(true);await page.evaluate(()=>{for(const socket of window.__recoverySockets)if(socket.readyState===1)socket.close(4000,'test disconnect')});await page.waitForSelector('.skycode-engine-disconnected',{timeout:10000});",
				"assert.equal((await invoke('status',{jobId:job.id})).status,'running');session.setPlaceholder({taskId:'fixture-task',title:'Recovery after'});await engine.controller.postStateToWebview();assert.equal(await page.$('[role=tab][title=\"Recovery after\"]'),null);",
				"await page.setOfflineMode(false);await page.waitForSelector('[role=tab][title=\"Recovery after\"]',{visible:true,timeout:15000});await page.waitForFunction(()=>!document.querySelector('.skycode-engine-disconnected')&&window.__recoverySockets.length>=2&&window.__recoverySockets.some(s=>s.readyState===1),{timeout:15000});",
				"assert.equal((await invoke('status',{jobId:job.id})).status,'running');assert.equal(starts,1);assert.equal(cancels,0);assert.equal(await page.evaluate(()=>location.hash),'');",
				"await page.reload({waitUntil:'domcontentloaded',timeout:15000});await page.waitForSelector('[role=tab][title=\"Recovery after\"]',{visible:true,timeout:15000});assert.equal(await page.evaluate(()=>location.hash),'');assert.equal((await invoke('status',{jobId:job.id})).status,'running');",
				"done=true;await until(async()=>(await invoke('status',{jobId:job.id})).status==='completed');assert.equal(starts,1);assert.equal(cancels,0);console.log('BROWSER_RECOVERY_READY');",
				"}finally{agent?.close();try{await browser?.close()}finally{try{await server?.close()}finally{await engine.close()}}}})().catch(e=>{console.error(String(e).replace(/[a-f0-9]{64}/g,'[REDACTED]'));process.exitCode=1})",
			].join("\n")
			const { stdout } = await promisify(execFile)(process.execPath, ["-e", script, bundle, root, workspace, ui, executable], {
				timeout: 75000, maxBuffer: 1024 * 1024, env: { ...process.env, HOME: root, USERPROFILE: root },
			}).catch(error => { throw new Error(String(error) + "\nstdout: " + error.stdout + "\nstderr: " + error.stderr) })
			assert.match(stdout, /BROWSER_RECOVERY_READY/)
		} finally {
			await rm(root, { recursive: true, force: true })
		}
	})
})
