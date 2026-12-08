import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { build } from "esbuild"
import { describe, it } from "mocha"

describe("Engine WebSocket (real Node process)", () => {
	it("authenticates clients, dispatches existing ProtoBus RPC and cleans up subscriptions", async function () {
		this.timeout(90000)
		const root = await mkdtemp(path.join(os.tmpdir(), "skycode-rpc-"))
		const workspace = path.join(root, "workspace")
		await mkdir(workspace)
		const bundle = path.join(root, "server.cjs")
		const adapter = path.join(root, "mcp.cjs")
		try {
			const built = await build({
				metafile: true,
				stdin: { contents: 'export { startStandaloneEngine } from "./src/engine/StandaloneEngine"; export { startEngineServer } from "./src/engine/EngineWebSocketServer"; export { getRequestRegistry } from "./src/core/controller/grpc-handler"; export { MessageStateHandler } from "./src/core/task/message-state"; export { TaskState } from "./src/core/task/TaskState"; export { StateManager } from "./src/core/storage/StateManager";', resolveDir: process.cwd(), sourcefile: "engine-test-entry.ts" },
				outfile: bundle, bundle: true, platform: "node", format: "cjs", tsconfig: "tsconfig.json",
				external: ["vscode", "onnxruntime-node"],
				define: { "import.meta.url": "_importMetaUrl" },
				banner: { js: "const _importMetaUrl=require('url').pathToFileURL(__filename)" },
				logLevel: "silent",
			})
			const editorImports = Object.entries(built.metafile!.inputs).filter(([, input]) => input.imports.some((item) => item.path === "vscode")).map(([file]) => file)
			assert.deepEqual(editorImports, [], "Engine RPC bundle must not import the editor runtime")
			await build({ entryPoints: ["src/engine/mcp-cli.ts"], outfile: adapter, bundle: true, platform: "node", format: "cjs", logLevel: "silent" })
			const code = [
				"const assert=require('node:assert/strict'); const Module=require('module'); const original=Module._load;",
				"Module._load=function(id,...args){if(id==='vscode')throw new Error('VS Code runtime dependency');return original.call(this,id,...args)};",
				"const {startStandaloneEngine,startEngineServer,getRequestRegistry,MessageStateHandler,TaskState,StateManager}=require(process.argv[1]);",
				"const delay=ms=>new Promise(r=>setTimeout(r,ms));",
				"const connect=(url,token)=>new Promise((resolve,reject)=>{const socket=new WebSocket(url,['skycode.v1','token.'+token]);socket.addEventListener('open',()=>resolve(socket),{once:true});socket.addEventListener('error',reject,{once:true})});",
				"const request=(socket,id,service,method,message={},stream=false)=>new Promise((resolve,reject)=>{const listener=e=>{const data=JSON.parse(e.data).grpc_response;if(data?.request_id!==id)return;socket.removeEventListener('message',listener);clearTimeout(timer);resolve(data)};const timer=setTimeout(()=>{socket.removeEventListener('message',listener);reject(Error('RPC deadline: '+method))},5000);socket.addEventListener('message',listener);socket.send(JSON.stringify({type:'grpc_request',grpc_request:{request_id:id,service,method,message,is_streaming:stream}}))});",
				"(async()=>{const engine=await startStandaloneEngine({workspace:process.argv[2],dataDirectory:process.argv[3],extensionDirectory:process.cwd(),memoryOnly:true,log:()=>{}});",
				"process.env.SKYCODE_MAX_EXTERNAL_AGENTS='3';const live=new Map();const cancelled=[];const server=await startEngineServer({controller:engine.controller,agentDiscovery:{workspace:engine.workspace,host:'standalone'},agentTrustedSession:true,agentLauncher:async(prompt)=>({sessionId:'external_'+require('node:crypto').randomUUID(),taskId:'test-task',snapshot:()=>({status:prompt.startsWith('parallel ')&&!live.get(prompt)?'running':'completed',result:prompt,contextUsage:{source:'last-reported-request',requestTimestamp:10,tokensUsed:1234,contextWindow:128000,autoCompactThresholdTokens:96000}}),cancel:async()=>{cancelled.push(prompt)},canContinue:()=>true,continue:async()=>undefined,close:async()=>{}})});try{",
				"assert.equal((await fetch(server.url+'/health')).status,200);",
				"const history=[];const messages=new MessageStateHandler({cwd:engine.workspace,taskId:'regression-test',ulid:'regression',taskState:new TaskState(),updateTaskHistory:async item=>{history.push(item);return history}});await messages.overwriteSkycodeMessages([{ts:1,type:'say',say:'text',text:'original'}]);assert.equal(history.length,1);await messages.overwriteSkycodeMessages([]);await messages.overwriteSkycodeMessages([{ts:2,type:'ask',ask:'resume_task'}]);assert.equal(history.length,1);await messages.overwriteSkycodeMessages([{ts:3,type:'say',say:'text',text:'new'}]);assert.equal(history.at(-1).ts,3);",
				"const state=StateManager.get();const storage=state.context.globalState;const originalUpdate=storage.update.bind(storage);let entered;let release;const started=new Promise(r=>entered=r);const gate=new Promise(r=>release=r);let first=true;const saved=[];storage.update=async(key,value)=>{if(key==='terminalOutputLineLimit'){saved.push(value);if(first){first=false;entered();await gate}}return originalUpdate(key,value)};state.setGlobalState('terminalOutputLineLimit',111);const flushing=state.flushPendingState();await started;state.setGlobalState('terminalOutputLineLimit',222);release();await flushing;await state.flushPendingState();assert.deepEqual(saved,[111,222]);storage.update=originalUpdate;",
				"await assert.rejects(connect(server.websocketUrl,'0'.repeat(64)));",
				"const socket=await connect(server.websocketUrl,server.token); const second=await connect(server.websocketUrl,server.token);",
				"const [a,b]=await Promise.all([request(socket,'same','skycode.StateService','subscribeToState',{},true),request(second,'same','skycode.StateService','subscribeToState',{},true)]);",
				"assert.ok(JSON.parse(a.message.stateJson).version);assert.ok(JSON.parse(b.message.stateJson).version);assert.equal(getRequestRegistry().getAllRequests().length,2);",
				"socket.send(JSON.stringify({type:'grpc_request_cancel',grpc_request_cancel:{request_id:'same'}}));",
				"for(let i=0;i<40&&getRequestRegistry().getAllRequests().length!==1;i++)await delay(25);assert.equal(getRequestRegistry().getAllRequests().length,1);",
				"const rejected=await request(socket,'invalid','skycode.StateService','constructor');assert.match(rejected.error,/Unknown rpc/);",
				"const created=await request(socket,'create','skycode.SessionService','createSession',{});assert.ok(created.message.sessionId);",
				"second.close();for(let i=0;i<40&&getRequestRegistry().getAllRequests().length;i++)await delay(25);assert.equal(getRequestRegistry().getAllRequests().length,0);socket.close();",
				"const {Client}=require('@modelcontextprotocol/sdk/client/index.js');const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');const delay25=()=>new Promise(r=>setTimeout(r,25));",
				"const client=new Client({name:'engine-test',version:'1.0.0'});try{await client.connect(new StdioClientTransport({command:process.execPath,args:[process.argv[4]],env:{...process.env,SKYCODE_ENGINE_URL:server.websocketUrl,SKYCODE_AGENT_TOKEN:server.agentToken}}));",
				"const direct=new WebSocket(server.websocketUrl,['skycode.v1','agent.'+server.agentToken]);await new Promise((resolve,reject)=>{direct.addEventListener('open',resolve,{once:true});direct.addEventListener('error',reject,{once:true})});const info=new Promise(resolve=>direct.addEventListener('message',e=>resolve(JSON.parse(e.data)),{once:true}));direct.send(JSON.stringify({type:'agent_request',id:require('node:crypto').randomUUID(),action:'info'}));const handshake=(await info).result;assert.equal(handshake.workspace,engine.workspace);assert.equal(handshake.trustedSession,true);assert.deepEqual(Object.keys(handshake).sort(),['diagnostics','host','instanceId','trustedSession','workspace'].sort());direct.close();const listed=await client.listTools();assert.equal(listed.tools.length,9);const invoke=async(name,args={})=>{const r=await client.callTool({name,arguments:args});assert.ok(!r.isError,JSON.stringify(r));return JSON.parse(r.content[0].text)};",
				"const job=await invoke('start_task',{prompt:'MCP round trip'});assert.notEqual(job.status,'awaiting_launch_approval');const result=await invoke('get_task',{jobId:job.id});assert.equal(result.status,'completed');assert.equal(result.result,'MCP round trip');assert.deepEqual(result.contextUsage,{source:'last-reported-request',requestTimestamp:10,tokensUsed:1234,contextWindow:128000,autoCompactThresholdTokens:96000});const events=await invoke('get_task_events',{jobId:job.id});assert.ok(events.some(e=>e.status==='completed'));const diag=await invoke('get_task_diagnostics',{jobId:job.id});assert.ok(Array.isArray(diag.messages));assert.ok(Array.isArray(diag.logs));assert.equal(diag.logScope,'engine-wide');",
				"const sid=result.sessionId;assert.match(sid,/^external_/);assert.ok((await invoke('list_sessions')).some(s=>s.sessionId===sid));",
				"const foreign='external_'+require('node:crypto').randomUUID();assert.equal((await client.callTool({name:'close_session',arguments:{sessionId:foreign}})).isError,true);",
				"assert.deepEqual(await invoke('close_session',{sessionId:sid}),{closed:sid});assert.deepEqual(await invoke('list_sessions'),[]);assert.equal((await invoke('get_task',{jobId:job.id})).result,'MCP round trip');",
				"const waitDone=async(id)=>{for(let i=0;i<40;i++){const r=await invoke('get_task',{jobId:id});if(r.status==='completed')return r;await delay25()}throw Error('Session did not complete: '+id)};",
				"const jobB=await waitDone((await invoke('start_task',{prompt:'close one'})).id);const jobC=await waitDone((await invoke('start_task',{prompt:'close two'})).id);",
				"const bulk=await invoke('close_completed_sessions',{});assert.deepEqual([...bulk.closed].sort(),[jobB.sessionId,jobC.sessionId].sort());assert.deepEqual(bulk.skipped,[]);assert.deepEqual(bulk.failed,[]);assert.deepEqual(await invoke('list_sessions'),[]);",
				"const parallel=await Promise.all(['parallel a','parallel b','parallel c'].map(prompt=>invoke('start_task',{prompt})));assert.equal(new Set(parallel.map(j=>j.id)).size,3);const overflow=await client.callTool({name:'start_task',arguments:{prompt:'parallel d'}});assert.equal(overflow.isError,true);for(const j of parallel)assert.equal((await invoke('get_task',{jobId:j.id})).status,'running');await invoke('cancel_task',{jobId:parallel[0].id});for(let i=0;i<40&&(await invoke('get_task',{jobId:parallel[0].id})).status!=='cancelled';i++)await delay25();assert.equal((await invoke('get_task',{jobId:parallel[0].id})).status,'cancelled');assert.deepEqual(cancelled,['parallel a']);for(const j of parallel.slice(1))assert.equal((await invoke('get_task',{jobId:j.id})).status,'running');live.set('parallel b',true);live.set('parallel c',true);assert.equal((await waitDone(parallel[1].id)).result,'parallel b');assert.equal((await waitDone(parallel[2].id)).result,'parallel c');assert.equal((await invoke('close_completed_sessions',{})).closed.length,2);",
				"await assert.rejects(connect(server.websocketUrl,server.agentToken));const WS=require('ws');const agent=new WS(server.websocketUrl,['skycode.v1'],{headers:{Authorization:'Bearer '+server.agentToken}});await new Promise((resolve,reject)=>{agent.once('open',resolve);agent.once('error',reject)});const denied=new Promise(resolve=>agent.once('message',raw=>resolve(JSON.parse(raw.toString()))));agent.send(JSON.stringify({type:'grpc_request',grpc_request:{request_id:'no',service:'skycode.SessionService',method:'createSession',message:{}}}));assert.equal((await denied).error,'Invalid agent request');agent.terminate();",
				"}finally{await client.close()}console.log('MCP_READY');",
				"const WSS=require('ws').WebSocketServer;const interrupted=new WSS({host:'127.0.0.1',port:0});await new Promise((resolve,reject)=>{interrupted.once('listening',resolve);interrupted.once('error',reject)});const received=[];interrupted.on('connection',ws=>ws.on('message',raw=>{received.push(JSON.parse(raw.toString()).action);ws.close()}));",
				"const isolated=new Client({name:'interrupted-test',version:'1.0.0'});try{await isolated.connect(new StdioClientTransport({command:process.execPath,args:[process.argv[4]],env:{...process.env,SKYCODE_ENGINE_URL:'ws://127.0.0.1:'+interrupted.address().port+'/rpc',SKYCODE_AGENT_TOKEN:'0'.repeat(64)}}));const lost=await isolated.callTool({name:'start_task',arguments:{prompt:'do not replay'}});assert.equal(lost.isError,true);assert.match(lost.content[0].text,/outcome unknown/);const lostRead=await isolated.callTool({name:'list_sessions',arguments:{}});assert.equal(lostRead.isError,true);assert.doesNotMatch(lostRead.content[0].text,/outcome unknown/);assert.deepEqual(received,['start','sessions']);assert.equal((await isolated.listTools()).tools.length,9);}finally{await isolated.close();await new Promise(r=>interrupted.close(r))}",
				"console.log('RPC_READY');}finally{await server.close();await engine.close();console.log('CLOSED')}})().catch(e=>{console.error(e);process.exitCode=1})",
			].join("\n")
			const { stdout } = await promisify(execFile)(process.execPath, ["-e", code, bundle, workspace, path.join(root, "data"), adapter], { timeout: 30000, maxBuffer: 1024 * 1024 }).catch(error => { throw new Error(String(error) + "\nstdout: " + error.stdout + "\nstderr: " + error.stderr) })
			assert.match(stdout, /RPC_READY/)
			assert.match(stdout, /MCP_READY/)
			assert.match(stdout, /CLOSED/)
		} finally {
			await rm(root, { recursive: true, force: true })
		}
	})
})
