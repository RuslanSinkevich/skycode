import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, rm, chmod } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { discoverEnginePairing, workspaceIdentity } from "../pairing.mjs"

test("discover only valid local pairing for exact workspace", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "skycode-bridge-"))
  t.after(() => rm(home, { recursive: true, force: true }))
  const workspace = await workspaceIdentity(home)
  const dir = path.join(home, ".skycode", "external-access", "v2")
  await mkdir(dir, { recursive: true, mode: 0o700 })
  assert.equal(await discoverEnginePairing(home, home), undefined)
  const receipt = path.join(dir, workspace.id + ".embedded.json")
  const data = { protocol: 2, url: "ws://127.0.0.1:12345/rpc", token: randomBytes(32).toString("hex"), instanceId: randomBytes(16).toString("hex"), host: "embedded" }
  await writeFile(receipt, JSON.stringify(data), { mode: 0o600 })
  assert.deepEqual(await discoverEnginePairing(home, home), data)
  await writeFile(receipt, JSON.stringify({ ...data, url: "ws://example.org:1234/rpc" }))
  await assert.rejects(discoverEnginePairing(home, home), /Invalid local/)
  if (process.platform !== "win32") {
    await writeFile(receipt, JSON.stringify(data))
    await chmod(receipt, 0o644)
    await assert.rejects(discoverEnginePairing(home, home), /Unsafe local/)
  }
})

test("MCP stdio exposes only Skycode agent operations and checks pairing before RPC", async t => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js")
  const { WebSocketServer } = await import("ws")
  const { fileURLToPath } = await import("node:url")
  const home = await mkdtemp(path.join(tmpdir(), "skycode-bridge-mcp-"))
  const workspace = await workspaceIdentity(home)
  const dir = path.join(home, ".skycode", "external-access", "v2")
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const token = randomBytes(32).toString("hex")
  const instanceId = randomBytes(16).toString("hex")
  const jobId = "12345678-1234-4234-8234-123456789abc"
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/rpc" })
  let actualInstance = instanceId
  let actions = []
  let authorized = true
  let promptReceived
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../cli.mjs", import.meta.url)), "--workspace", workspace.workspace],
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stderr: "pipe",
  })
  const client = new Client({ name: "skycode-bridge-test", version: "0.1.0" })
  t.after(async () => {
    await client.close()
    for (const socket of server.clients) socket.terminate()
    await new Promise(resolve => server.close(resolve))
    await rm(home, { recursive: true, force: true })
  })
  await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject) })
  server.on("connection", (socket, req) => {
    authorized &&= req.headers.authorization === "Bearer " + token && socket.protocol === "skycode.v1"
    socket.on("message", raw => {
      const input = JSON.parse(raw.toString())
      actions.push(input.action)
      if (input.action === "start") promptReceived = input.prompt
      const result = input.action === "info"
        ? { workspace: workspace.workspace, host: "embedded", instanceId: actualInstance, trustedSession: true }
        : { id: jobId, status: "completed" }
      socket.send(JSON.stringify({ type: "agent_response", id: input.id, result }))
    })
  })
  const receipt = path.join(dir, workspace.id + ".embedded.json")
  await writeFile(receipt, JSON.stringify({
    protocol: 2, url: "ws://127.0.0.1:" + server.address().port + "/rpc", token, instanceId, host: "embedded",
  }), { mode: 0o600 })
  await client.connect(transport)
  const list = await client.listTools()
  assert.deepEqual(list.tools.map(tool => tool.name).sort(), [
    "cancel_task", "close_session", "continue_task", "decide_command_approval", "get_engine_info",
    "get_task", "get_task_diagnostics", "get_task_events", "list_sessions", "start_task",
  ])
  const info = await client.callTool({ name: "get_engine_info", arguments: {} })
  assert.equal(info.isError, undefined)
  const details = JSON.parse(info.content[0].text)
  assert.equal(details.connected, true)
  assert.equal(details.delegatedApprovals, false)
  assert.equal(Object.hasOwn(details, "token"), false)
  const start = await client.callTool({ name: "start_task", arguments: { prompt: "Analyze README without modifying files" } })
  assert.equal(JSON.parse(start.content[0].text).id, jobId)
  assert.equal(promptReceived, "Analyze README without modifying files")
  const result = await client.callTool({ name: "get_task", arguments: { jobId } })
  assert.equal(JSON.parse(result.content[0].text).status, "completed")
  actualInstance = randomBytes(16).toString("hex")
  const denied = await client.callTool({ name: "start_task", arguments: { prompt: "Do not run" } })
  assert.equal(denied.isError, true)
  assert.match(denied.content[0].text, /instance mismatch/)
  assert.deepEqual(actions, ["info", "info", "start", "info", "status", "info"])
  assert.equal(authorized, true)
  await rm(receipt)
  const disconnected = await client.callTool({ name: "get_engine_info", arguments: {} })
  assert.equal(disconnected.isError, true)
  assert.match(disconnected.content[0].text, /No paired Skycode Engine/)
})
