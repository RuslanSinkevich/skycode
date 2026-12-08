import { expect } from "chai"
import type { ApiProviderInfo } from "../index"
import type { OpenAiCompatibleModelInfo } from "@/shared/api"
import { resolveNativeToolCalls } from "../tool-protocol"
import { ApiFormat } from "@/shared/proto/skycode/models"

const provider = (providerId: string, id: string, supportsTools?: boolean): ApiProviderInfo => ({
	providerId, model: { id, info: { supportsPromptCache: false, supportsTools } as OpenAiCompatibleModelInfo }, mode: "act",
})

describe("Native tool protocol selection", () => {
	it("uses declared capability or opt-in independently of the model name", () => {
		for (const id of ["gpt-99", "Qwen/Qwen3.8", "GLM-6", "unknown"]) {
			expect(resolveNativeToolCalls(provider("openai", id, true))).to.equal(true)
			expect(resolveNativeToolCalls(provider("openai", id, true), false)).to.equal(false)
			expect(resolveNativeToolCalls(provider("openai", id), true)).to.equal(true)
			expect(resolveNativeToolCalls(provider("openai", id))).to.equal(false)
			expect(resolveNativeToolCalls(provider("openai", id, false), true)).to.equal(false)
		}
	})
	it("falls back to XML when the adapter cannot send native tools", () => {
		for (const id of ["ollama", "yandexgpt", "litellm", "vscode-lm", "claude-code"]) {
			expect(resolveNativeToolCalls(provider(id, "model", true), true)).to.equal(false)
		}
	})
	it("preserves existing mandatory native integrations", () => {
		expect(resolveNativeToolCalls(provider("gigachat", "model"), false)).to.equal(true)
		const p = provider("openai-native", "model")
		p.model.info.apiFormat = ApiFormat.OPENAI_RESPONSES
		expect(resolveNativeToolCalls(p, false)).to.equal(true)
	})
})
