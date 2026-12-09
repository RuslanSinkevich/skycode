// Skycode Bridge: read-only local discovery, based on Skycode EnginePairing.ts.
import { createHash } from "node:crypto"
import { lstat, readFile, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

export async function workspaceIdentity(input) {
  const workspace = await realpath(input)
  const normalized = process.platform === "win32" ? workspace.toLowerCase() : workspace
  return { workspace, id: createHash("sha256").update(normalized).digest("hex") }
}
export async function discoverEnginePairing(input, home = homedir()) {
  const { id } = await workspaceIdentity(input)
  for (const host of ["embedded", "standalone"]) {
    const file = path.join(home, ".skycode", "external-access", "v2", id + "." + host + ".json")
    let stat
    try { stat = await lstat(file) } catch (error) {
      if (error.code === "ENOENT") continue
      throw error
    }
    if (!stat.isFile() || stat.size > 16384 ||
        (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()))) {
      throw new Error("Unsafe local Skycode pairing record")
    }
    const value = JSON.parse(await readFile(file, "utf8"))
    const match = typeof value?.url === "string" && /^ws:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/rpc$/.exec(value.url)
    if (value?.protocol !== 2 || value.host !== host || !match || Number(match[1]) > 65535 ||
        typeof value.token !== "string" || !/^[a-f0-9]{64}$/.test(value.token) ||
        typeof value.instanceId !== "string" || !/^[a-f0-9]{32}$/.test(value.instanceId)) {
      throw new Error("Invalid local Skycode pairing record")
    }
    return value
  }
}
