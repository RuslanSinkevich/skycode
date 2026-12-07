import platformConfigs from "./platform-configs.json"
import { BrowserRpcTransport } from "./BrowserRpcTransport"

/**
 * Shared platform contract for Embedded and Standalone. Both use the same ProtoBus messages.
 */
export interface PlatformConfig {
	showNavbar: boolean
	postMessage: PostMessageFunction
	encodeMessage: MessageEncoder
	decodeMessage: MessageDecoder
	togglePlanActKeys: string
	supportsTerminalMentions: boolean
}

declare global {
	function acquireVsCodeApi(): any
}

// Initialize the vscode API if available
const vsCodeApi = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null

const browserMode = !vsCodeApi && typeof document !== "undefined" && document.body?.hasAttribute("data-skycode-engine")
const browserTransport = browserMode ? new BrowserRpcTransport() : undefined

const postMessage: PostMessageFunction = (message: any) => {
	if (vsCodeApi) {
		vsCodeApi.postMessage(message)
	} else if (browserTransport) {
		browserTransport.postMessage(message)
	} else {
		console.log("postMessage fallback: ", message)
	}
}

// Callers should use this in the situations where the react component is not available.
export const PLATFORM_CONFIG: PlatformConfig = {
	showNavbar: browserMode || platformConfigs.vscode.showNavbar,
	postMessage,
	encodeMessage: <T>(message: T, _encoder: (_: T) => unknown) => message,
	decodeMessage: <T>(message: any, _decoder: (_: { [key: string]: any }) => T) => message,
	togglePlanActKeys: platformConfigs.vscode.togglePlanActKeys,
	supportsTerminalMentions: !browserMode && platformConfigs.vscode.supportsTerminalMentions,
}

// Function types for platform-specific behaviors
type PostMessageFunction = (message: any) => void
type MessageEncoder = <T>(message: T, encoder: (_: T) => unknown) => any
type MessageDecoder = <T>(message: any, decoder: (_: { [key: string]: any }) => T) => T
