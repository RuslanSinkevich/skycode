import { expect } from "chai"
import { estimateTokens } from "../../../context/context-management/contextBreakdown"
import { getSystemPrompt } from "../index"
import type { SystemPromptContext } from "../types"

describe("System prompt budget audit", () => {
	it("measures active profiles and checks tool declarations in every mode", async function () {
		this.timeout(30000)
		const modes = ["act", "plan", "ask", "debug", "chat"] as const
		const profiles = [
			{ name: "standard/xml", providerId: "openai", native: false, compact: false },
			{ name: "standard/qwen-xml", providerId: "openai", native: false, compact: false, modelId: "qwen3.8-27b-fp8" },
			{ name: "standard/openai", providerId: "openai", native: true, compact: false },
			{ name: "standard/anthropic", providerId: "anthropic", native: true, compact: false },
			{ name: "standard/gemini", providerId: "gemini", native: true, compact: false },
			{ name: "compact/xml", providerId: "openai", native: false, compact: true },
			{ name: "compact/native", providerId: "openai", native: true, compact: true },
		]
		for (const profile of profiles) {
			const results = []
			for (const mode of modes) {
				const context: SystemPromptContext = {
					cwd: "/test/project", ide: "TestIde", osName: "Windows", isTesting: true, mode,
					providerInfo: {
						providerId: profile.providerId,
						model: { id: profile.modelId ?? "future-model", info: { supportsPromptCache: false } },
						mode,
					},
					enableNativeToolCalls: profile.native,
					enableParallelToolCalling: false,
					lightweightMode: profile.compact,
					useSimplifiedEditTools: profile.compact,
					strictPlanModeEnabled: true,
					supportsBrowserUse: false, skycodeWebToolsEnabled: false,
					focusChainSettings: { enabled: true, remindSkycodeInterval: 6 },
					preferredLanguage: "Russian", preferredLanguageInstructions: "Respond in Russian.",
					globalSkycodeRulesFileInstructions: "NATIVE_GLOBAL_RULE_MARKER",
					localSkycodeRulesFileInstructions: "NATIVE_LOCAL_RULE_MARKER",
					...{ localCursorRulesFileInstructions: "FOREIGN_CURSOR_MARKER", localCursorRulesDirInstructions: "FOREIGN_CURSOR_DIR_MARKER", localWindsurfRulesFileInstructions: "FOREIGN_WINDSURF_MARKER", localAgentsRulesFileInstructions: "FOREIGN_AGENTS_MARKER" },
				}
				const { systemPrompt: prompt, tools, budget } = await getSystemPrompt(context)
				expect(budget.baseChars).to.equal(prompt.length)
				expect(budget.TOOL_USE_SECTION).to.be.greaterThan(0)
				expect(budget.globalSkycodeRulesFileInstructions).to.equal("NATIVE_GLOBAL_RULE_MARKER".length)
				expect(prompt).to.include("NATIVE_GLOBAL_RULE_MARKER")
				expect(prompt).to.include("NATIVE_LOCAL_RULE_MARKER")
				expect(prompt).not.to.include("FOREIGN_")
				const toolJson = tools ? JSON.stringify(tools) : ""
				const names = tools
					? tools.map((tool: any) => tool.function?.name ?? tool.name)
					: [...prompt.matchAll(/^## ([a-z_]+)$/gm)].map(match => match[1])
				expect(prompt.length, profile.name + "/" + mode).to.be.greaterThan(100)
				expect(!!tools?.length).to.equal(profile.native)
				expect(names).to.include("read_file")
				expect(prompt).to.include("these are preferences, not restrictions.")
				expect(prompt).to.include("Known file: read_file")
				const withoutEditor = await getSystemPrompt({ ...context, supportsEditorDiagnostics: false })
				const withoutEditorNames = withoutEditor.tools
					? withoutEditor.tools.map((tool: any) => tool.function?.name ?? tool.name)
					: [...withoutEditor.systemPrompt.matchAll(/^## ([a-z_]+)$/gm)].map(match => match[1])
				expect(withoutEditorNames).to.deep.equal(names.filter(name => name !== "read_diagnostics"))
				const withEditor = await getSystemPrompt({ ...context, supportsEditorDiagnostics: true })
				const withEditorNames = withEditor.tools
					? withEditor.tools.map((tool: any) => tool.function?.name ?? tool.name)
					: [...withEditor.systemPrompt.matchAll(/^## ([a-z_]+)$/gm)].map(match => match[1])
				expect(withEditorNames).to.include("read_diagnostics")
				expect(names).not.to.include("focus_chain")
				expect(names).not.to.include("web_search")
				expect(names).not.to.include("web_fetch")
				expect(names).not.to.include("browser_action")
				expect(names).not.to.include("use_mcp_tool")
				// Contract wording: the active prompt must describe partial results,
				// soft command waits and static visuals without misleading examples.
				const declarations = tools ? toolJson : prompt
				if (names.includes("read_symbol")) {
					expect(declarations).to.include("up to 400 lines per definition")
					expect(declarations).to.include("containing directory")
				}
				if (names.includes("execute_command")) {
					expect(declarations).to.include("explicit timeout disables VS Code's default 20-second auto-proceed")
					expect(declarations).to.include("still running has not completed")
				}
				if (!tools && names.includes("show_visual")) {
					expect(prompt).to.include("<div><h3>Card title</h3><p>Card content</p></div>")
					expect(prompt).not.to.include("<table>...</table>")
				}
				if (mode === "act" || mode === "debug") {
					expect(prompt).to.include("read missing ranges before editing elsewhere")
				}
				expect(toolJson).not.to.include("{{CWD}}")
				expect(toolJson).not.to.include("{{MULTI_ROOT_HINT}}")
				expect(new Set(names).size).to.equal(names.length)
				if (mode === "ask" || mode === "chat" || mode === "plan") {
					for (const name of ["write_to_file", "replace_in_file", "replace_text", "delete_block", "apply_patch", "edit_notebook"]) {
						expect(names, profile.name + "/" + mode).not.to.include(name)
					}
				}
				if (mode === "ask" || mode === "chat" || profile.compact) expect(names).not.to.include("execute_command")
				if (mode === "act" || mode === "debug") {
					expect(names).to.include(profile.compact ? "replace_text" : "replace_in_file")
					expect(names).not.to.include(profile.compact ? "replace_in_file" : "replace_text")
				}
				results.push({ mode, systemChars: prompt.length, systemEst: Math.round(estimateTokens(prompt)),
					nativeToolsChars: toolJson.length, nativeToolsEst: Math.round(estimateTokens(toolJson)) })
			}
			console.log("[PromptBudget] " + JSON.stringify({ variant: profile.name, native: profile.native, results }))
		}
	})
})
