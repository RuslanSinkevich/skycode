import { expect } from "chai"
import type { McpHub } from "@/services/mcp/McpHub"
import { ModelFamily } from "@/shared/prompts"
import { PromptRegistry } from "../registry/PromptRegistry"
import type { SystemPromptContext } from "../types"
import { mockProviderInfo } from "./integration.test"

describe("PromptRegistry", () => {
	let registry: PromptRegistry
	const mockContext: SystemPromptContext = {
		cwd: "/test/project",
		ide: "TestIde",
		supportsBrowserUse: true,
		mcpHub: {
			getServers: () => [],
			getMcpServersPath: () => "/test/mcp-servers",
			getSettingsDirectoryPath: () => "/test/settings",
			clientVersion: "1.0.0",
			disposables: [],
		} as unknown as McpHub,
		focusChainSettings: {
			enabled: true,
			remindSkycodeInterval: 6,
		},
		browserSettings: {
			viewport: {
				width: 1280,
				height: 720,
			},
		},
		isTesting: true,
		providerInfo: mockProviderInfo,
	}

	beforeEach(() => {
		// Get a fresh instance for each test
		PromptRegistry.dispose()
		registry = PromptRegistry.getInstance()
	})

	describe("getInstance", () => {
		it("should return singleton instance", () => {
			const instance1 = PromptRegistry.getInstance()
			const instance2 = PromptRegistry.getInstance()

			expect(instance1).to.equal(instance2)
		})
	})

	describe("getModelFamily", () => {
		it("uses one standard profile for any model name and either protocol", async () => {
			await registry.load()
			for (const id of ["gpt-5", "gpt-99", "Qwen/Qwen3.8-Flash-Next-FP8", "glm-6", "claude-sonnet-4", "gemini-3", "unknown-model"]) {
				for (const enableNativeToolCalls of [false, true]) {
					const context = { ...mockContext, providerInfo: { ...mockProviderInfo, model: { ...mockProviderInfo.model, id } }, enableNativeToolCalls }
					expect(registry.getModelFamily(context)).to.equal(ModelFamily.GENERIC)
					const result = await registry.getWithTools(context)
					expect(!!result.tools?.length).to.equal(enableNativeToolCalls)
					expect(result.systemPrompt.includes("## read_file")).to.equal(!enableNativeToolCalls)
				}
			}
		})

		it("selects compact only for explicit compact or lightweight settings", async () => {
			await registry.load()
			expect(registry.getModelFamily({ ...mockContext, lightweightMode: true })).to.equal(ModelFamily.XS)
			expect(registry.getModelFamily({ ...mockContext, providerInfo: { ...mockProviderInfo, customPrompt: "compact" } })).to.equal(ModelFamily.XS)
		})

		it("keeps concurrent native and XML requests isolated", async () => {
			const [native, xml] = await Promise.all([
				registry.getWithTools({ ...mockContext, enableNativeToolCalls: true }),
				registry.getWithTools({ ...mockContext, enableNativeToolCalls: false }),
			])
			expect(native.tools).to.be.an("array").that.is.not.empty
			expect(native.systemPrompt).not.to.include("## read_file")
			expect(xml.tools).to.be.undefined
			expect(xml.systemPrompt).to.include("## read_file")
		})
	})

	describe("get method", () => {
		it("should handle fallback to generic variant", async () => {
			try {
				// Try to get a prompt for an unknown model
				// This should fallback to generic or throw an appropriate error
				const prompt = await registry.get(mockContext)

				// If we get a prompt, it should be a string
				expect(prompt).to.be.a("string")
				if (prompt.length > 0) {
					expect(prompt.length).to.be.greaterThan(10)
				}
			} catch (error) {
				// It's okay if it throws an error about missing variants
				expect(error).to.be.instanceOf(Error)
			}
		})
	})

	describe("getAvailableModels", () => {
		it("should return list of available model IDs", () => {
			const models = registry.getAvailableModels()
			expect(models).to.be.an("array")
			// Should be empty initially since no variants are loaded
			expect(models.length).to.be.greaterThanOrEqual(0)
		})
	})

	describe("registerComponent", () => {
		it("should register custom components", () => {
			const mockComponent = async () => "CUSTOM COMPONENT"

			registry.registerComponent("custom", mockComponent)

			expect((registry as any).components.custom).to.equal(mockComponent)
		})
	})

	describe("basic functionality", () => {
		it("should be able to create registry instance", () => {
			expect(registry).to.be.instanceOf(PromptRegistry)
		})

		it("should have required methods", () => {
			expect(registry.get).to.be.a("function")
			expect(registry.getVersion).to.be.a("function")
			expect(registry.getByTag).to.be.a("function")
			expect(registry.registerComponent).to.be.a("function")
			expect(registry.getAvailableModels).to.be.a("function")
		})
	})
})
