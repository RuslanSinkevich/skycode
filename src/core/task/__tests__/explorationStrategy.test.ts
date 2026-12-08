import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { explorationCheckpoint, explorationGuidance } from "../explorationStrategy"
import { ExplorationTrace } from "../explorationTrace"
import { readCacheDecision, canStubReread, type ReadFileCacheEntry } from "../tools/handlers/readFileSlicing"
import { MODEL_SESSION_LIMITS } from "@shared/prompts"

describe("Profile-based exploration strategy", () => {
	it("uses soft early checkpoints for all finite profiles, not model names", () => {
		const weak = MODEL_SESSION_LIMITS.weak.maxConsecutiveReadOnlyTools
		const medium = MODEL_SESSION_LIMITS.medium.maxConsecutiveReadOnlyTools
		assert.equal(explorationCheckpoint(2, weak), undefined)
		assert.equal(explorationCheckpoint(3, weak), "early")
		assert.equal(explorationCheckpoint(6, weak), "regular")
		assert.equal(explorationCheckpoint(5, medium), undefined)
		assert.equal(explorationCheckpoint(6, medium), "early")
		assert.equal(explorationCheckpoint(7, medium), undefined)
		assert.equal(explorationCheckpoint(12, medium), "regular")
		assert.equal(explorationCheckpoint(100, MODEL_SESSION_LIMITS.strong.maxConsecutiveReadOnlyTools), undefined)
		assert.equal(explorationCheckpoint(4, 7), "early")
		assert.equal(explorationCheckpoint(1, 1), "regular")
		assert.equal(explorationCheckpoint(1, 0), undefined)
	})
	it("preserves read-only coverage, verification and approvals", () => {
		const hint = explorationGuidance(6)
		assert.match(hint, /continue targeted reads needed for coverage/)
		assert.match(hint, /smallest permitted change/)
		assert.match(hint, /skip required verification/)
		assert.match(hint, /change files in read-only tasks, or bypass approvals/)
	})
	it("keeps frequently accessed target IDs across bounded eviction", () => {
		const trace = new ExplorationTrace()
		const read = (path: string, request: number) => trace.observe({ tool: "read_file", params: { path }, result: "x", request, elapsedMs: 1 })
		read("hot.ts", 1)
		for (let i = 0; i < 127; i++) read(`cold${i}.ts`, i + 2)
		read("hot.ts", 129)
		read("another.ts", 130)
		read("hot.ts", 131)
		assert.match(trace.snapshot().at(-1)!.text, /target=1 targetReads=3 sameCall=3 /)
	})
	it("explains cache misses without weakening history validity checks", () => {
		const entry: ReadFileCacheEntry = { hash: "x", historyLength: 4, deletedRangeKey: "", totalLines: 12, generation: 1 }
		assert.equal(readCacheDecision(undefined, "x", undefined, 5, 1), "no-entry")
		assert.equal(readCacheDecision(entry, "y", undefined, 5, 1), "content-changed")
		assert.equal(readCacheDecision(entry, "x", undefined, 5, 2), "history-rewritten")
		assert.equal(readCacheDecision(entry, "x", [0, 1], 5, 1), "range-changed")
		assert.equal(readCacheDecision(entry, "x", undefined, 3, 1), "history-shortened")
		assert.equal(readCacheDecision({ ...entry, deletedRangeKey: "0-4" }, "x", [0, 4], 5, 1), "history-deleted")
		assert.equal(readCacheDecision(entry, "x", undefined, 5, 1), "hit")
		assert.equal(canStubReread(entry, "x", undefined, 5, 1), true)
		assert.equal(canStubReread(entry, "x", undefined, 5, 2), false)
	})
})
