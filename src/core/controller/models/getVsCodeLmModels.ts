import { EmptyRequest } from "@shared/proto/skycode/common"
import { VsCodeLmModelsArray } from "@shared/proto/skycode/models"
import type { VsCodeNativeModel } from "../../../shared/proto-conversions/models/vscode-lm-models-conversion"
import { Logger } from "@/shared/services/Logger"
import { convertVsCodeNativeModelsToProtoModels } from "../../../shared/proto-conversions/models/vscode-lm-models-conversion"
import { Controller } from ".."

let listModels: () => PromiseLike<VsCodeNativeModel[]> = async () => []

export function registerVsCodeModelList(provider: () => PromiseLike<VsCodeNativeModel[]>): void {
	listModels = provider
}

/**
 * Fetches available models from VS Code LM API
 * @param controller The controller instance
 * @param request Empty request
 * @returns Array of VS Code LM models
 */
export async function getVsCodeLmModels(_controller: Controller, _request: EmptyRequest): Promise<VsCodeLmModelsArray> {
	try {
		const models = await listModels()

		const protoModels = convertVsCodeNativeModelsToProtoModels(models || [])

		return VsCodeLmModelsArray.create({ models: protoModels })
	} catch (error) {
		Logger.error("Error fetching VS Code LM models:", error)
		return VsCodeLmModelsArray.create({ models: [] })
	}
}
