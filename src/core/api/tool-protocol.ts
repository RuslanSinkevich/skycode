import type { ApiProviderInfo } from "./index"
import { ApiFormat } from "@/shared/proto/skycode/models"
import type { OpenAiCompatibleModelInfo } from "@/shared/api"

/** Adapters that actually transmit tool declarations and normalize returned tool calls. */
const NATIVE_TOOL_PROVIDERS = new Set([
	"anthropic", "gemini", "openai", "openai-native", "openai-codex", "openrouter",
	"deepseek", "qwen", "qwen-code", "qwen-web", "lmstudio", "gigachat",
])

/** Native capability is determined by transport and metadata, not a model-name match. */
export function resolveNativeToolCalls(provider: ApiProviderInfo | undefined, requested?: boolean): boolean {
	if (!provider || !NATIVE_TOOL_PROVIDERS.has(provider.providerId)) return false
	const info = provider.model?.info as OpenAiCompatibleModelInfo | undefined
	if (info?.supportsTools === false) return false
	// Preserve existing mandatory native integrations.
	if (info?.apiFormat === ApiFormat.OPENAI_RESPONSES || provider.providerId === "gigachat") return true
	// An explicit false selects XML. Unknown support needs opt-in.
	return requested ?? info?.supportsTools === true
}
