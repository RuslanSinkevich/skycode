# Skycode Bridge

Local MCP stdio adapter for [Skycode AI](https://github.com/RuslanSinkevich/skycode). Delegate engineering tasks from Claude, Codex and other local MCP clients to your own model running through Skycode Engine v2.

[npm package](https://www.npmjs.com/package/skycode-bridge) · [MCP Registry](https://registry.modelcontextprotocol.io/) (`io.github.RuslanSinkevich/skycode-bridge`)

## Requirements

Skycode AI 0.6.13 or a compatible Engine v2 build, Node.js 22+, and one trusted local project folder. Configure the model in Skycode and enable MCP v2 in Connections, or use `Skycode: Connect External Agents (MCP)`.

The bridge does not start the Engine, require its own model key, or expose independent Git, shell or file editing tools. It is independent of Codex Bridge. Skycode executes tasks using its local permissions.

## Connect

Claude Code, macOS/Linux, from the project directory:

```sh
claude mcp add --transport stdio skycode -- npx -y skycode-bridge@0.1.1 --workspace "$PWD"
claude mcp get skycode
```

Codex, Windows PowerShell, from the project directory:

```powershell
codex mcp add skycode -- npx -y skycode-bridge@0.1.1 --workspace "$($PWD.Path)"
```

For Claude Desktop and other local MCP stdio clients, merge this example into your existing configuration. Replace both paths with actual absolute paths; on macOS, `command -v npx` identifies the executable.

```json
{
  "mcpServers": {
    "skycode": {
      "command": "/absolute/path/to/npx",
      "args": ["-y", "skycode-bridge@0.1.1", "--workspace", "/absolute/path/to/project"]
    }
  }
}
```

On Windows, clients unable to launch npx directly can use `cmd.exe` with arguments `/c`, `npx`, `-y`, `skycode-bridge@0.1.1`, `--workspace`, and the absolute project path. Restart the client after editing its configuration. Browser-only clients cannot launch local stdio processes.

## Tools

| Tool | Purpose |
|---|---|
| get_engine_info | Check live pairing and permission flags |
| start_task | Delegate a new task |
| get_task | Read status, pending approval and result |
| cancel_task | Cancel an owned external job |
| continue_task | Continue an owned completed session |
| list_sessions | List external sessions |
| close_session | Explicitly close a completed tab, retain history |
| decide_command_approval | Decide an exact pending terminal command if delegated |
| get_task_events | Read lifecycle events |
| get_task_diagnostics | Read bounded sanitized diagnostics |

## First test

Keep launch confirmation enabled and delegated terminal approval disabled. Call `get_engine_info`, then `start_task` with "Read README.md and summarize the project. Do not modify files or run commands." Confirm the launch locally and poll `get_task` at reasonable intervals. Compare the result with the Skycode tab. Disconnect MCP in Skycode; a subsequent call must fail. Test edits and cancellation in a disposable project first.

## Security

The adapter reads a private pairing record for the exact workspace, verifies Engine identity and uses authenticated loopback WebSocket RPC. It does not expose a remote listener. Never share pairing records, tokens or browser URLs with tokens. Existing local approvals apply. Delegate terminal approval only to trusted clients. This is not a sandbox or isolation from other processes of the same OS user. If a mutating RPC has an unknown outcome, verify task/session state instead of blindly repeating it.

## Development and status

From this package directory: `npm install`, then `npm test`. Automated stdio/mock-Engine tests passed. Real Claude/macOS interoperability awaits independent validation.

Version 0.1.1 is published on npm and registered in the official MCP Registry. Apache-2.0, see LICENSE.
