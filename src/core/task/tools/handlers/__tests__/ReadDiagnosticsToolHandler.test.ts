import assert from "node:assert/strict"
import { afterEach, beforeEach, describe, it } from "mocha"
import sinon from "sinon"
import { HostProvider } from "@/hosts/host-provider"
import { createNodeHostBridge } from "@/hosts/node/NodeHostBridge"
import { t } from "@/i18n/backend-i18n"
import { SkycodeDefaultTool } from "@/shared/tools"
import type { ToolUse } from "@core/assistant-message"
import { TaskState } from "../../../TaskState"
import type { TaskConfig } from "../../types/TaskConfig"
import { ReadDiagnosticsToolHandler } from "../ReadDiagnosticsToolHandler"

describe("ReadDiagnosticsToolHandler verification semantics", () => {
	let sandbox: sinon.SinonSandbox
	beforeEach(() => { sandbox = sinon.createSandbox() })
	afterEach(() => { sandbox.restore() })

	const block = { type: "tool_use", name: SkycodeDefaultTool.READ_DIAGNOSTICS, params: {}, partial: false } as ToolUse
	const setup = (hostBridge: ReturnType<typeof createNodeHostBridge>) => {
		sandbox.stub(HostProvider, "get").returns({ hostBridge } as HostProvider)
		const say = sandbox.stub().resolves(undefined)
		const executeCommandTool = sandbox.stub().rejects(new Error("Unexpected command"))
		const config = {
			cwd: process.cwd(),
			taskState: new TaskState(),
			callbacks: { say, executeCommandTool, removeLastPartialMessageIfExistsWithType: sandbox.stub().resolves() },
		} as unknown as TaskConfig
		return { config, say, executeCommandTool }
	}

	it("does not report a standalone compatibility stub as successful verification", async () => {
		const host = createNodeHostBridge(process.cwd())
		const getDiagnostics = sandbox.stub(host.workspaceClient, "getDiagnostics").resolves({ fileDiagnostics: [] })
		const { config, say, executeCommandTool } = setup(host)
		const result = await new ReadDiagnosticsToolHandler().execute(config, block)
		assert.match(String(result), /^Diagnostics unavailable:/)
		assert.match(String(result), /No compiler, linter or tests were run/)
		assert.equal(getDiagnostics.callCount, 0)
		assert.equal(executeCommandTool.callCount, 0)
		assert.equal(JSON.parse(say.firstCall.args[1]).content, t("task.diagnosticsUnavailable"))
		assert.match(config.taskState.toolDiagnostics.snapshot()[0].text, /stage=diagnostics code=unavailable/)
	})

	it("labels a real empty editor snapshot without claiming a clean build", async () => {
		const host = createNodeHostBridge(process.cwd())
		host.diagnosticsSource = "editor"
		const getDiagnostics = sandbox.stub(host.workspaceClient, "getDiagnostics").resolves({ fileDiagnostics: [] })
		const { config, say, executeCommandTool } = setup(host)
		const result = await new ReadDiagnosticsToolHandler().execute(config, block)
		assert.match(String(result), /current editor diagnostics snapshot/)
		assert.match(String(result), /does not establish that a compiler, linter or tests ran/)
		assert.equal(getDiagnostics.callCount, 1)
		assert.equal(executeCommandTool.callCount, 0)
		assert.equal(JSON.parse(say.firstCall.args[1]).content, t("task.diagnosticsSnapshotEmpty"))
		assert.match(config.taskState.toolDiagnostics.snapshot()[0].text, /stage=diagnostics code=snapshot-empty/)
	})

	it("distinguishes a failed request from an empty snapshot without leaking the raw error", async () => {
		const host = createNodeHostBridge(process.cwd())
		host.diagnosticsSource = "editor"
		sandbox.stub(host.workspaceClient, "getDiagnostics").rejects(new Error("private details"))
		const { config, say } = setup(host)
		const result = await new ReadDiagnosticsToolHandler().execute(config, block)
		assert.match(String(result), /^Diagnostics unavailable:/)
		assert.doesNotMatch(String(result), /private details/)
		assert.equal(JSON.parse(say.firstCall.args[1]).content, t("task.diagnosticsFailed"))
		assert.match(config.taskState.toolDiagnostics.snapshot()[0].text, /stage=diagnostics code=snapshot-failed/)
	})

	it("fails closed when the host does not advertise a diagnostics source", async () => {
		const host = createNodeHostBridge(process.cwd())
		delete host.diagnosticsSource
		const getDiagnostics = sandbox.stub(host.workspaceClient, "getDiagnostics").resolves({ fileDiagnostics: [] })
		const { config } = setup(host)
		const result = await new ReadDiagnosticsToolHandler().execute(config, block)
		assert.match(String(result), /^Diagnostics unavailable:/)
		assert.equal(getDiagnostics.callCount, 0)
	})
})
