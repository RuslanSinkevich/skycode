import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, it } from "mocha"
import { nodeTaskEditorHost } from "@/hosts/task-editor-host"
import { DiffStore, type DiffStateStorage } from "../../storage/DiffStore"
import { FileSnapshotStorage } from "../../storage/FileSnapshotStorage"
import { HunkApplier } from "../HunkApplier"
import { HunkReverter } from "../HunkReverter"
import { PositionTracker } from "../PositionTracker"
import { SystemEditGuard } from "../SystemEditGuard"

describe("Node diff engine", () => {
	it("applies and rejects hunks on a real file without an editor context", async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), "skycode-node-diff-"))
		const values = new Map<string, unknown>()
		const state: DiffStateStorage = {
			get: <T>(key: string, fallback: T): T => (values.get(key) as T | undefined) ?? fallback,
			async update(key, value) {
				values.set(key, value)
			},
		}
		const store = new DiffStore(state)
		try {
			const snapshots = new FileSnapshotStorage(root)
			await snapshots.initialize()
			const tracker = new PositionTracker(store)
			const guard = new SystemEditGuard()
			const applier = new HunkApplier(store, snapshots, tracker, guard, nodeTaskEditorHost)
			const reverter = new HunkReverter(store, snapshots, tracker, guard, nodeTaskEditorHost)
			const group = store.createResponseGroup(Date.now(), "node")
			const file = path.join(root, "example.ts")
			const initial = Buffer.from("\uFEFFone\r\ntwo\r\nthree", "utf8")
			await writeFile(file, initial)

			const id = await applier.applyReplacement(file, 2, ["two"], ["new", "line"], group)
			assert.equal((await readFile(file)).toString("utf8"), "\uFEFFone\r\nnew\r\nline\r\nthree")
			assert.equal(store.getHunk(id)?.status, "pending")

			await reverter.reject(id)
			assert.deepEqual(await readFile(file), initial)
			assert.equal(store.getHunk(id)?.status, "rejected")

			const accepted = await applier.applyReplacement(file, 2, ["two"], ["accepted"], group)
			await reverter.accept(accepted)
			assert.equal((await readFile(file)).toString("utf8"), "\uFEFFone\r\naccepted\r\nthree")
			assert.equal(store.getHunk(accepted)?.status, "accepted")
		} finally {
			store.dispose()
			await rm(root, { recursive: true, force: true })
		}
	})
})
