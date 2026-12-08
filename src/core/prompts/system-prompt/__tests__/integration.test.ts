import { expect } from "chai"
import type { McpHub } from "@/services/mcp/McpHub"
import { getSystemPrompt } from "../index"
import type { SystemPromptContext } from "../types"

export const mockProviderInfo = {
	providerId: "test",
	model: { id: "fast", info: { supportsPromptCache: false } },
	mode: "act" as const,
}

const makeProviderInfo = (modelId: string, providerId: string = "test") => ({
	providerId: modelId.includes("ollama") ? "ollama" : providerId,
	model: { ...mockProviderInfo.model, id: modelId },
	mode: "act" as const,
	customPrompt: providerId.includes("lmstudio") || providerId.includes("ollama") ? "compact" : undefined,
})

const baseContext: SystemPromptContext = {
	cwd: "/test/project",
	ide: "TestIde",
	supportsBrowserUse: true,
	skycodeWebToolsEnabled: true,
	mcpHub: {
		getServers: () => [
			{
				uid: "1234567",
				name: "test-server",
				status: "connected",
				config: '{"command": "test"}',
				tools: [{ name: "test_tool", description: "A test tool", inputSchema: { type: "object", properties: {} } }],
				resources: [],
				resourceTemplates: [],
			},
		],
	} as unknown as McpHub,
	focusChainSettings: { enabled: true, remindSkycodeInterval: 6 },
	browserSettings: { viewport: { width: 1280, height: 720 } },
	globalSkycodeRulesFileInstructions: "Follow global rules",
	localSkycodeRulesFileInstructions: "Follow local rules",
	preferredLanguageInstructions: "Prefer TypeScript",
	isTesting: true,
	providerInfo: mockProviderInfo,
	enableNativeToolCalls: false,
}

const TEST_TIMEOUT = 30000

function toolNames(prompt: string, tools: Awaited<ReturnType<typeof getSystemPrompt>>["tools"]): string[] {
	return tools
		? tools.map((tool) => "function" in tool ? tool.function.name : "name" in tool ? String(tool.name) : "")
		: [...prompt.matchAll(/^## ([a-z_]+)$/gm)].map((match) => match[1])
}

describe("Prompt System Integration Tests", () => {
	const providers = [
		{ providerId: "openai", modelId: "future-model", native: false },
		{ providerId: "openai", modelId: "future-model", native: true },
		{ providerId: "anthropic", modelId: "future-model", native: true },
		{ providerId: "gemini", modelId: "future-model", native: true },
		{ providerId: "lmstudio", modelId: "qwen3_coder", native: false },
	]

	for (const { providerId, modelId, native } of providers) {
		const context: SystemPromptContext = {
			...baseContext, providerInfo: makeProviderInfo(modelId, providerId), enableNativeToolCalls: native,
		}
		describe(`${providerId} / ${native ? "Native" : "XML"}`, () => {
			it("generates a complete prompt and one declaration per tool", async function () {
				this.timeout(TEST_TIMEOUT)
				const { systemPrompt, tools } = await getSystemPrompt(context)
				expect(systemPrompt).to.be.a("string").with.length.greaterThan(100)
				expect(systemPrompt).not.to.include("{{TOOL_USE_SECTION}}")
				expect(!!tools?.length).to.equal(native)
				const names = toolNames(systemPrompt, tools)
				expect(names).to.include("read_file")
				expect(new Set(names).size).to.equal(names.length)
				expect(systemPrompt.includes("## read_file")).to.equal(!native)
			})

			it("excludes browser tools when browser support is disabled", async function () {
				this.timeout(TEST_TIMEOUT)
				const { systemPrompt, tools } = await getSystemPrompt({ ...context, supportsBrowserUse: false })
				expect(toolNames(systemPrompt, tools)).not.to.include("browser_action")
			})

			it("excludes disconnected MCP tools", async function () {
				this.timeout(TEST_TIMEOUT)
				const { systemPrompt, tools } = await getSystemPrompt({
					...context, mcpHub: { getServers: () => [] } as unknown as McpHub,
				})
				const names = toolNames(systemPrompt, tools)
				expect(names).not.to.include("use_mcp_tool")
				expect(names).not.to.include("access_mcp_resource")
				expect(names.some((name) => name.includes("test_tool"))).to.equal(false)
				expect(systemPrompt).not.to.include("test-server")
			})

			it("excludes task progress parameters when focus chain is disabled", async function () {
				this.timeout(TEST_TIMEOUT)
				const { systemPrompt, tools } = await getSystemPrompt({
					...context, focusChainSettings: { enabled: false, remindSkycodeInterval: 0 },
				})
				expect(systemPrompt).not.to.include("UPDATING TASK PROGRESS")
				expect(JSON.stringify(tools ?? [])).not.to.include('"task_progress"')
				expect(systemPrompt).not.to.include("<task_progress>")
			})
		})
	}

	for (const mode of ["ask", "chat"] as const) {
		it(`hides write tool declarations in XML prompts in ${mode} mode`, async () => {
			const { systemPrompt } = await getSystemPrompt({
				...baseContext, mode, providerInfo: makeProviderInfo("qwen3_coder", "lmstudio"),
			})
			expect(systemPrompt).to.include("## read_file")
			for (const tool of ["write_to_file", "replace_in_file", "execute_command"]) {
				expect(systemPrompt).not.to.include(`## ${tool}\n`)
			}
		})
	}

	it("instructs the model to present its plan in Plan mode", async () => {
		const { systemPrompt } = await getSystemPrompt({
			...baseContext, mode: "plan", providerInfo: makeProviderInfo("qwen3_coder", "lmstudio"),
		})
		expect(systemPrompt).to.include("Use plan_mode_respond to discuss findings, trade-offs and a concrete plan.")
		expect(systemPrompt).not.to.include("Never output plans or summaries")
	})

	it("includes connected MCP servers and user rules", async () => {
		const { systemPrompt } = await getSystemPrompt(baseContext)
		expect(systemPrompt).to.include("test-server")
		expect(systemPrompt).to.include("test_tool")
		expect(systemPrompt).to.include("Follow global rules")
		expect(systemPrompt).to.include("Follow local rules")
		expect(systemPrompt).to.include("Prefer TypeScript")
		expect(systemPrompt).to.include("USER'S CUSTOM INSTRUCTIONS")
	})

	it("includes task progress instructions when enabled", async () => {
		const { systemPrompt } = await getSystemPrompt(baseContext)
		expect(systemPrompt).to.include("UPDATING TASK PROGRESS")
	})

	it("handles invalid context gracefully", async function () {
		this.timeout(TEST_TIMEOUT)
		const { systemPrompt } = await getSystemPrompt({} as SystemPromptContext)
		expect(systemPrompt).to.be.a("string")
	})

	it("handles undefined optional context properties", async function () {
		this.timeout(TEST_TIMEOUT)
		const { systemPrompt } = await getSystemPrompt({
			cwd: undefined, ide: "", supportsBrowserUse: undefined, mcpHub: undefined,
			focusChainSettings: undefined, providerInfo: mockProviderInfo,
		})
		expect(systemPrompt).to.be.a("string")
		expect(systemPrompt).not.to.include("{{TOOL_USE_SECTION}}")
	})
})
