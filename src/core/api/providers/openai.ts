import { supportsCompatibleReasoningEffort } from "@shared/api"
import { DefaultAzureCredential, getBearerTokenProvider } from "@azure/identity"
import { azureOpenAiDefaultApiVersion, ModelInfo, OpenAiCompatibleModelInfo, openAiModelInfoSaneDefaults } from "@shared/api"
import OpenAI, { AzureOpenAI } from "openai"
import type { ChatCompletionReasoningEffort, ChatCompletionTool } from "openai/resources/chat/completions"
import { SkycodeStorageMessage } from "@/shared/messages/content"
import { fetch } from "@/shared/net"
import { ApiHandler, CommonApiHandlerOptions } from "../index"
import { withRetry } from "../retry"
import { convertToOpenAiMessages } from "../transform/openai-format"
import { convertToR1Format } from "../transform/r1-format"
import { ApiStream } from "../transform/stream"
import { getOpenAIToolParams, ToolCallProcessor } from "../transform/tool-call-processor"
import { ThinkTagStreamParser } from "../transform/think-tag-parser"
import { StreamObservationCounter } from "../transform/stream-observation"
import { LlmRequestMetrics, observeLlmFetch } from "../transform/llm-request-metrics"
import { measureRequestContext, observeRequestUsage } from "../transform/request-context-observation"
import {
	isExtraSamplingRejection,
	isExtraSamplingUnsupported,
	markExtraSamplingUnsupported,
	qwenSampling,
} from "./qwenSampling"

interface OpenAiHandlerOptions extends CommonApiHandlerOptions {
	openAiApiKey?: string
	openAiBaseUrl?: string
	azureApiVersion?: string
	azureIdentity?: boolean
	openAiHeaders?: Record<string, string>
	openAiModelId?: string
	openAiModelInfo?: OpenAiCompatibleModelInfo
	reasoningEffort?: string
	thinkingBudgetTokens?: number
}

export class OpenAiHandler implements ApiHandler {
	private options: OpenAiHandlerOptions
	private client: OpenAI | undefined
	private currentStream: any = null

	constructor(options: OpenAiHandlerOptions) {
		this.options = options
	}

	abort(): void {
		try {
			this.currentStream?.controller?.abort?.()
		} catch {
			// stream may already be closed
		}
		this.currentStream = null
	}

	private getAzureAudienceScope(baseUrl?: string): string {
		const url = baseUrl?.toLowerCase() ?? ""
		if (url.includes("azure.us")) { return "https://cognitiveservices.azure.us/.default" }
		if (url.includes("azure.com")) { return "https://cognitiveservices.azure.com/.default" }
		return "https://cognitiveservices.azure.com/.default"
	}

	private ensureClient(): OpenAI {
		if (!this.client) {
			if (!this.options.openAiApiKey && !this.options.azureIdentity) {
				throw new Error("OpenAI API key or Azure Identity Authentication is required")
			}
			try {
				const baseUrl = this.options.openAiBaseUrl?.toLowerCase() ?? ""
				const isAzureDomain = baseUrl.includes("azure.com") || baseUrl.includes("azure.us")
				// Azure API shape slightly differs from the core API shape...
				if (
					this.options.azureApiVersion ||
					(isAzureDomain && !this.options.openAiModelId?.toLowerCase().includes("deepseek"))
				) {
					if (this.options.azureIdentity) {
						this.client = new AzureOpenAI({
							baseURL: this.options.openAiBaseUrl,
							azureADTokenProvider: getBearerTokenProvider(
								new DefaultAzureCredential(),
								this.getAzureAudienceScope(this.options.openAiBaseUrl),
							),
							apiVersion: this.options.azureApiVersion || azureOpenAiDefaultApiVersion,
							defaultHeaders: this.options.openAiHeaders,
							fetch: observeLlmFetch(fetch),
						})
					} else {
						this.client = new AzureOpenAI({
							baseURL: this.options.openAiBaseUrl,
							apiKey: this.options.openAiApiKey,
							apiVersion: this.options.azureApiVersion || azureOpenAiDefaultApiVersion,
							defaultHeaders: this.options.openAiHeaders,
							fetch: observeLlmFetch(fetch),
						})
					}
				} else {
					this.client = new OpenAI({
						baseURL: this.options.openAiBaseUrl,
						apiKey: this.options.openAiApiKey,
						defaultHeaders: this.options.openAiHeaders,
						fetch: observeLlmFetch(fetch),
					})
				}
			} catch (error: any) {
				throw new Error(`Error creating OpenAI client: ${error.message}`)
			}
		}
		return this.client
	}

	@withRetry()
	async *createMessage(systemPrompt: string, messages: SkycodeStorageMessage[], tools?: ChatCompletionTool[]): ApiStream {
		const client = this.ensureClient()
		const modelId = this.options.openAiModelId ?? ""
		const isDeepseekReasoner = modelId.includes("deepseek-reasoner")
		const isR1FormatRequired = this.options.openAiModelInfo?.isR1FormatRequired ?? false
		const isReasoningModelFamily =
			supportsCompatibleReasoningEffort(modelId)
		// Qwen3/Qwen3.5 models: enable thinking mode so reasoning goes into <think> tags
		// parsed by ThinkTagStreamParser instead of appearing as plain text.
		// [SKYCODE] Только по явному запросу: раньше режим включался всем моделям с "qwen3" в id,
		// без настройки и без следа в UI, а сообщение пользователя молча переписывалось.
		const modelIdLower = modelId.toLowerCase()
		const thinkingRequested = (this.options.thinkingBudgetTokens ?? 0) > 0
		const isQwen3ThinkingModel = thinkingRequested && (modelIdLower.includes("qwen3") || modelIdLower.includes("qwen-3"))

		let openAiMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [
			{ role: "system", content: systemPrompt },
			...convertToOpenAiMessages(messages),
		]
		// [SKYCODE] Заданная температура отправляется как есть, включая 0. Раньше явный 0
		// означал «не отправлять параметр» — то есть выставленный руками ноль давал дефолт
		// провайдера, а получить настоящий 0 можно было только оставив поле пустым.
		const configuredTemperature = Number(this.options.openAiModelInfo?.temperature)
		let temperature: number | undefined = Number.isFinite(configuredTemperature)
			? configuredTemperature
			: openAiModelInfoSaneDefaults.temperature
		let reasoningEffort: ChatCompletionReasoningEffort | undefined
		let maxTokens: number | undefined

		if (this.options.openAiModelInfo?.maxTokens && this.options.openAiModelInfo.maxTokens > 0) {
			maxTokens = Number(this.options.openAiModelInfo.maxTokens)
		} else {
			maxTokens = undefined
		}

		if (isDeepseekReasoner || isR1FormatRequired) {
			openAiMessages = convertToR1Format([{ role: "user", content: systemPrompt }, ...messages])
		}

		if (isReasoningModelFamily) {
			openAiMessages = [{ role: "developer", content: systemPrompt }, ...convertToOpenAiMessages(messages)]
			temperature = undefined // does not support temperature
			reasoningEffort = (this.options.reasoningEffort as ChatCompletionReasoningEffort) || "medium"
		}

		// Qwen3 local thinking mode: prepend "/think\n" to the last user message.
		// This is the official Qwen3 way to enable per-turn thinking mode.
		// The model then outputs reasoning inside <think>...</think> tags,
		// which ThinkTagStreamParser extracts as reasoning chunks.
		if (isQwen3ThinkingModel) {
			for (let i = openAiMessages.length - 1; i >= 0; i--) {
				const msg = openAiMessages[i]
				if (msg.role === "user" && typeof msg.content === "string") {
					openAiMessages = [
						...openAiMessages.slice(0, i),
						{ ...msg, content: `/think\n${msg.content}` },
						...openAiMessages.slice(i + 1),
					]
					break
				}
			}
		}

		// [SKYCODE] Qwen3 с температурой 0 зацикливается — подставляем рекомендованную выборку
		const qwen = isReasoningModelFamily ? undefined : qwenSampling(modelId, temperature)
		if (qwen) {
			temperature = qwen.temperature
		}

		const buildParams = (withExtraSampling: boolean) =>
			({
				model: modelId,
				messages: openAiMessages,
				temperature,
				max_tokens: maxTokens,
				reasoning_effort: reasoningEffort,
				stream: true,
				stream_options: { include_usage: true },
				...(qwen && withExtraSampling ? { top_p: qwen.top_p, top_k: qwen.top_k } : {}),
				...getOpenAIToolParams(tools),
			}) as OpenAI.Chat.ChatCompletionCreateParamsStreaming
		const baseUrl = this.options.openAiBaseUrl
		const sendExtraSampling = !!qwen && !isExtraSamplingUnsupported(baseUrl)
		const observation = new StreamObservationCounter()
		const contextObservation = measureRequestContext(systemPrompt, messages, openAiMessages, tools)
		const metrics = new LlmRequestMetrics(modelId)
		let outcome: "completed" | "error" | "interrupted" = "interrupted"
		try {
			let stream: AsyncIterable<OpenAI.Chat.ChatCompletionChunk>
			try {
				stream = await metrics.run(() => client.chat.completions.create(buildParams(sendExtraSampling)))
			} catch (error) {
				// [SKYCODE] Шлюз не принял top_k/top_p — повторяем один раз без них и запоминаем для этого baseUrl
				if (!sendExtraSampling || !isExtraSamplingRejection(error)) {
					throw error
				}
				markExtraSamplingUnsupported(baseUrl)
				stream = await metrics.run(() => client.chat.completions.create(buildParams(false)))
			}
			this.currentStream = stream as any

			const toolCallProcessor = new ToolCallProcessor()
			const thinkParser = new ThinkTagStreamParser()
			let nativeReasoningReceived = false

			for await (const chunk of stream) {
				observation.raw(chunk.choices?.[0])
				const delta = chunk.choices?.[0]?.delta
				if (delta?.content || (delta && "reasoning_content" in delta && delta.reasoning_content) || delta?.tool_calls?.length) metrics.content()

				// Native reasoning_content (some LM Studio versions, cloud APIs)
				if (delta && "reasoning_content" in delta && delta.reasoning_content) {
					nativeReasoningReceived = true
					observation.emitted("reasoning", typeof delta.reasoning_content === "string" ? delta.reasoning_content.length : 0)
					yield {
						type: "reasoning",
						reasoning: (delta.reasoning_content as string | undefined) || "",
					}
				}

				if (delta?.content) {
					if (nativeReasoningReceived) {
						observation.emitted("text", delta.content.length)
						yield { type: "text", text: delta.content }
					} else {
						const { reasoning, text } = thinkParser.process(delta.content)
						if (reasoning) { observation.emitted("reasoning", reasoning.length); yield { type: "reasoning", reasoning } }
						if (text) { observation.emitted("text", text.length); yield { type: "text", text } }
					}
				}

				if (delta?.tool_calls) {
					for (const tool of toolCallProcessor.processToolCallDeltas(delta.tool_calls)) {
						observation.emitted("toolDeltas")
						yield tool
					}
				}

				if (chunk.usage) {
					observeRequestUsage(contextObservation, chunk.usage)
					const promptTokens = chunk.usage.prompt_tokens || 0
					const cachedTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? (chunk.usage as { prompt_cache_hit_tokens?: number }).prompt_cache_hit_tokens ?? 0
					// @ts-expect-error-next-line
					const cacheMissTokens = chunk.usage.prompt_cache_miss_tokens || 0
					yield {
						type: "usage",
						inputTokens: Math.max(0, promptTokens - cachedTokens - cacheMissTokens),
						outputTokens: chunk.usage.completion_tokens || 0,
						cacheReadTokens: cachedTokens,
						cacheWriteTokens: cacheMissTokens,
					}
				}
			}
			outcome = "completed"
			yield { type: "observation", observation: { ...observation.completed(contextObservation), requestId: metrics.id } }
		} catch (error) {
			outcome = error instanceof Error && (error.name === "AbortError" || error.name === "APIUserAbortError") ? "interrupted" : "error"
			throw error
		} finally {
			metrics.finish(outcome, observation.completed(contextObservation))
		}
	}

	getModel(): { id: string; info: ModelInfo } {
		return {
			id: this.options.openAiModelId ?? "",
			info: this.options.openAiModelInfo ?? openAiModelInfoSaneDefaults,
		}
	}
}
