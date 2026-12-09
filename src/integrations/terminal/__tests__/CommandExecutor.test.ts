import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { describe, it } from "mocha"
import { CommandExecutor } from "../CommandExecutor"
import { StandaloneTerminalManager } from "../standalone/StandaloneTerminalManager"
import type { CommandExecutorCallbacks, TerminalProcessResultPromise } from "../types"

describe("CommandExecutor cancellation", () => {
	it("detects an executing foreground command before it is detached and awaits termination", async () => {
		const manager = new StandaloneTerminalManager()
		const emitter = new EventEmitter()
		let resolveProcess!: () => void
		const promise = new Promise<void>((resolve) => { resolveProcess = resolve })
		let terminated = false
		const process = Object.assign(promise, {
			on: emitter.on.bind(emitter),
			once: emitter.once.bind(emitter),
			continue: resolveProcess,
			terminate: async () => {
				await new Promise<void>((resolve) => setTimeout(resolve, 10))
				terminated = true
				emitter.emit("completed")
				resolveProcess()
			},
		}) as unknown as TerminalProcessResultPromise
		manager.getOrCreateTerminal = async () => ({ terminal: { show() {} } }) as Awaited<ReturnType<typeof manager.getOrCreateTerminal>>
		manager.runCommand = () => process
		const activity: boolean[] = []
		const callbacks: CommandExecutorCallbacks = {
			say: async () => undefined,
			ask: async () => ({ response: "yesButtonClicked" }),
			updateBackgroundCommandState: (running) => activity.push(running),
			updateSkycodeMessage: async () => {},
			getSkycodeMessages: () => [],
			addToUserMessageContent: () => {},
		}
		const executor = new CommandExecutor({
			cwd: processCwd(),
			taskId: "test-task",
			ulid: "test",
			terminalExecutionMode: "backgroundExec",
			terminalManager: manager,
		}, callbacks)
		assert.equal(executor.hasActiveBackgroundCommand(), false)
		const execution = executor.execute("test", 5)
		await new Promise<void>((resolve) => setImmediate(resolve))
		assert.equal(manager.hasActiveBackgroundCommands(), false)
		assert.equal(executor.hasActiveBackgroundCommand(), true)
		assert.equal(await executor.cancelBackgroundCommand(), true)
		assert.equal(terminated, true)
		assert.equal(executor.hasActiveBackgroundCommand(), false)
		assert.equal((await execution)[0], true)
		assert.equal(activity[0], true)
		assert.equal(activity.at(-1), false)
	})
})

function processCwd(): string {
	return process.cwd()
}
