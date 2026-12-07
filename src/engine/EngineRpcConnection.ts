import { randomUUID } from "node:crypto"
import type { Controller } from "@/core/controller"
import { getRequestRegistry, handleGrpcRequest } from "@/core/controller/grpc-handler"
import type { ExtensionMessage } from "@/shared/ExtensionMessage"
import type { GrpcRequest } from "@/shared/WebviewMessage"

/** One authenticated transport connection. Wire IDs are scoped to the connection. */
export class EngineRpcConnection {
	private readonly requests = new Map<string, string>()
	private closed = false

	constructor(
		private readonly controller: Controller,
		private readonly send: (message: ExtensionMessage) => void,
		private readonly limit = 128,
	) {}

	async receive(input: unknown): Promise<void> {
		if (this.closed || !input || typeof input !== "object") return
		const envelope = input as Record<string, unknown>
		if (envelope.type === "grpc_request_cancel") {
			const cancel = envelope.grpc_request_cancel as { request_id?: unknown } | undefined
			if (typeof cancel?.request_id !== "string") return
			const internalId = this.requests.get(cancel.request_id)
			if (internalId) {
				this.requests.delete(cancel.request_id)
				getRequestRegistry().cancelRequest(internalId)
			}
			return
		}
		if (envelope.type !== "grpc_request") return
		const request = envelope.grpc_request as Partial<GrpcRequest> | undefined
		if (!request || typeof request.request_id !== "string" || !/^[\w.-]{1,128}$/.test(request.request_id)) return
		const wireId = request.request_id
		const error = (message: string) => this.send({
			type: "grpc_response", grpc_response: { request_id: wireId, error: message, is_streaming: false },
		})
		if (this.requests.has(wireId)) return
		if (this.requests.size >= this.limit) return error("Too many active requests")
		if (typeof request.service !== "string" || !/^skycode\.[A-Za-z]+Service$/.test(request.service) ||
			typeof request.method !== "string" || !/^[a-zA-Z][a-zA-Z0-9]*$/.test(request.method) ||
			typeof request.is_streaming !== "boolean" || !request.message || typeof request.message !== "object" ||
			(request.tab_id !== undefined && typeof request.tab_id !== "string")) return error("Invalid RPC request")
		const internalId = randomUUID()
		this.requests.set(wireId, internalId)
		try {
			await handleGrpcRequest(this.controller, async (response) => {
				if (this.closed || this.requests.get(wireId) !== internalId) return false
				const grpc = response.grpc_response
				if (!grpc) return false
				if (!grpc.is_streaming) {
					this.requests.delete(wireId)
					getRequestRegistry().cancelRequest(internalId)
				}
				this.send({ ...response, grpc_response: { ...grpc, request_id: wireId } })
				return true
			}, { ...request, request_id: internalId } as GrpcRequest)
		} catch {
			if (!this.closed && this.requests.get(wireId) === internalId) {
				this.requests.delete(wireId)
				error("RPC failed")
			}
		} finally {
			// A streaming handler may register after its connection has already closed.
			if (this.requests.get(wireId) !== internalId) getRequestRegistry().cancelRequest(internalId)
		}
	}

	close(): void {
		this.closed = true
		for (const id of this.requests.values()) getRequestRegistry().cancelRequest(id)
		this.requests.clear()
	}
}
