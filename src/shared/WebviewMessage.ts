export type EmbeddedAccessStatus = { state: "closed" | "starting" | "stopping" | "browser" | "mcp"; busy: boolean; requiresLaunchApproval?: boolean; autoConnect?: boolean; delegatesApprovals?: boolean }

export interface WebviewMessage {
	type:
		| "grpc_request"
		| "grpc_request_cancel"
		| "executeVsCodeCommand"
		| "updateIndexingConfig"
		| "indexingCommand"
		| "dismissIndexingPrompt"
		| "externalAccessCommand"
	grpc_request?: GrpcRequest
	grpc_request_cancel?: GrpcCancel
	// Dev tools: execute VS Code command directly
	executeVsCodeCommand?: {
		command: string
		args?: any[]
	}
	// Indexing: update config settings
	indexingConfigUpdate?: {
		key: string
		value: any
	}
	// Indexing: execute command
	indexingCommandAction?: "reindex" | "clear" | "pause" | "resume" | "clearEmbeddingCache"
	externalAccessCommand?: { action: "status" | "start" | "stop" | "copy" | "save" | "standalone-open" | "standalone-stop" | "embedded-connect" | "embedded-stop" | "embedded-launch-approval" | "embedded-auto-connect" | "embedded-delegate"; mode?: "confirm" | "trusted" | "metadata" | "analysis" | "full"; port?: number; autoConnect?: boolean; requiresLaunchApproval?: boolean; delegatesApprovals?: boolean }
}

export type GrpcRequest = {
	service: string
	method: string
	message: any // JSON serialized protobuf message
	request_id: string // For correlating requests and responses
	is_streaming: boolean // Whether this is a streaming request
	tab_id?: string // [SKYCODE] Вкладка, которую видел пользователь при отправке (только unary)
}

export type GrpcCancel = {
	request_id: string // ID of the request to cancel
}

export type SkycodeAskResponse = "yesButtonClicked" | "noButtonClicked" | "messageResponse"

export type SkycodeCheckpointRestore = "task" | "workspace" | "taskAndWorkspace"

export type TaskFeedbackType = "thumbs_up" | "thumbs_down"
