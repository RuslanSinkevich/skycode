import type { SkycodeMessage } from "@shared/ExtensionMessage"
import { EmptyRequest, StringRequest } from "@shared/proto/skycode/common"
import { AskResponseRequest, NewTaskRequest } from "@shared/proto/skycode/task"
import { useCallback } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { SlashServiceClient, TaskServiceClient } from "@/services/grpc-client"
import type { ButtonActionType } from "../shared/buttonConfig"
import { hasBackgroundCommandForSession } from "../shared/backgroundCommandActivity"
import type { ChatState, MessageHandlers } from "../types/chatTypes"

/**
 * Custom hook for managing message handlers
 * Handles sending messages, button clicks, and task management
 */
export function useMessageHandlers(messages: SkycodeMessage[], chatState: ChatState): MessageHandlers {
	const extensionState = useExtensionState()
	const { currentSessionId } = extensionState
	const backgroundCommandRunning = hasBackgroundCommandForSession(extensionState)
	const {
		setInputValue,
		setSelectedImages,
		setSelectedFiles,
		setSendingDisabled,
		setEnableButtons,
		skycodeAsk,
		lastMessage,
	} = chatState

	// Handle sending a message
	const handleSendMessage = useCallback(
		async (text: string, images: string[], files: string[]) => {
			const messageToSend = text.trim()
			const hasContent = messageToSend || images.length > 0 || files.length > 0

			if (hasContent) {
				let messageSent = false

				if (messages.length === 0) {
					await TaskServiceClient.newTask(
						NewTaskRequest.create({
							sessionId: currentSessionId,
							text: messageToSend,
							images,
							files,
						}),
					)
					messageSent = true
				} else if (skycodeAsk) {
					// Cursor-style: все ask типы используют messageResponse для продолжения чата.
					// resume_task использует yesButtonClicked для возобновления прерванной работы.
					if (skycodeAsk === "resume_task") {
						await TaskServiceClient.askResponse(
							AskResponseRequest.create({
								sessionId: currentSessionId,
								approvalId: String(lastMessage?.ts),
								responseType: "yesButtonClicked",
								text: messageToSend,
								images,
								files,
							}),
						)
						messageSent = true
					} else {
						// All other ask types (including completion_result, resume_completed_task) use messageResponse.
						// This allows continuous conversation without creating new tasks.
						switch (skycodeAsk) {
							case "followup":
							case "plan_mode_respond":
							case "tool":
							case "browser_action_launch":
							case "command":
							case "command_output":
							case "use_mcp_server":
							case "completion_result":
							case "resume_completed_task":
							case "mistake_limit_reached":
							case "api_req_failed":
							case "new_task":
							case "condense":
								await TaskServiceClient.askResponse(
									AskResponseRequest.create({
										sessionId: currentSessionId,
										approvalId: String(lastMessage?.ts),
										responseType: "messageResponse",
										text: messageToSend,
										images,
										files,
									}),
								)
								messageSent = true
								break
						}
					}
				} else if (messages.length > 0) {
					// No skycodeAsk - send message directly.
					// Note: If AI is working, InputSection handles queuing.
					await TaskServiceClient.askResponse(
						AskResponseRequest.create({
							sessionId: currentSessionId,
							approvalId: String(lastMessage?.ts),
							responseType: "messageResponse",
							text: messageToSend,
							images,
							files,
						}),
					)
					messageSent = true
				}

				// Only clear input if message was actually sent.
				// sendingDisabled is managed by buttonConfig in ActionButtons, not here.
				if (messageSent) {
					setInputValue((current) => current === text ? "" : current)
					setSelectedImages((current) => current.filter((v) => !images.includes(v)))
					setSelectedFiles((current) => current.filter((v) => !files.includes(v)))

					// User just sent something — re-enable auto-scroll for the upcoming response.
					if ("disableAutoScrollRef" in chatState) {
						;(chatState as any).disableAutoScrollRef.current = false
					}
				}
			}
		},
		[currentSessionId, lastMessage?.ts, messages.length, skycodeAsk, setInputValue, setSelectedImages, setSelectedFiles, chatState],
	)

	// Start a new task
	const startNewTask = useCallback(async () => {
		await TaskServiceClient.clearTask(EmptyRequest.create({}))
		// Focus textarea after UI resets
		setTimeout(() => chatState.textAreaRef.current?.focus(), 100)
	}, [chatState.textAreaRef])

	// Clear input state helper
	const clearInputState = useCallback(() => {
		setInputValue("")
		setSelectedImages([])
		setSelectedFiles([])
	}, [setInputValue, setSelectedImages, setSelectedFiles])

	// Execute button action based on type
	const executeButtonAction = useCallback(
		async (actionType: ButtonActionType, text?: string, images?: string[], files?: string[]) => {
			const trimmedInput = text?.trim()
			const hasContent = trimmedInput || (images && images.length > 0) || (files && files.length > 0)

			switch (actionType) {
				case "retry":
					// For API retry (api_req_failed), always send simple approval without content
					await TaskServiceClient.askResponse(
						AskResponseRequest.create({
							sessionId: currentSessionId,
							approvalId: String(lastMessage?.ts),
							responseType: "yesButtonClicked",
						}),
					)
					clearInputState()
					break
				case "approve":
					if (hasContent) {
						await TaskServiceClient.askResponse(
							AskResponseRequest.create({
								sessionId: currentSessionId,
								approvalId: String(lastMessage?.ts),
								responseType: "yesButtonClicked",
								text: trimmedInput,
								images: images,
								files: files,
							}),
						)
					} else {
						await TaskServiceClient.askResponse(
							AskResponseRequest.create({
								sessionId: currentSessionId,
								approvalId: String(lastMessage?.ts),
								responseType: "yesButtonClicked",
							}),
						)
					}
					clearInputState()
					break

				case "reject":
					if (hasContent) {
						await TaskServiceClient.askResponse(
							AskResponseRequest.create({
								sessionId: currentSessionId,
								approvalId: String(lastMessage?.ts),
								responseType: "noButtonClicked",
								text: trimmedInput,
								images: images,
								files: files,
							}),
						)
					} else {
						await TaskServiceClient.askResponse(
							AskResponseRequest.create({
								sessionId: currentSessionId,
								approvalId: String(lastMessage?.ts),
								responseType: "noButtonClicked",
							}),
						)
					}
					clearInputState()
					break

				case "proceed":
					if (hasContent) {
						await TaskServiceClient.askResponse(
							AskResponseRequest.create({
								sessionId: currentSessionId,
								approvalId: String(lastMessage?.ts),
								responseType: "yesButtonClicked",
								text: trimmedInput,
								images: images,
								files: files,
							}),
						)
					} else {
						await TaskServiceClient.askResponse(
							AskResponseRequest.create({
								sessionId: currentSessionId,
								approvalId: String(lastMessage?.ts),
								responseType: "yesButtonClicked",
							}),
						)
					}
					clearInputState()
					break

				case "new_task":
					if (skycodeAsk === "new_task") {
						await TaskServiceClient.newTask(
							NewTaskRequest.create({
							sessionId: currentSessionId,
								text: lastMessage?.text,
								images: [],
								files: [],
							}),
						)
					} else {
						await startNewTask()
					}
					break

				case "cancel":
					if (backgroundCommandRunning) {
						await TaskServiceClient.cancelBackgroundCommand(EmptyRequest.create({ sessionId: currentSessionId }))
					} else {
						await TaskServiceClient.cancelTask(EmptyRequest.create({ sessionId: currentSessionId }))
					}
					// Clear any pending state that might interfere with resume
					setSendingDisabled(false)
					setEnableButtons(true)
					break

				case "utility":
					switch (skycodeAsk) {
						case "condense":
							await SlashServiceClient.condense(StringRequest.create({ value: lastMessage?.text })).catch((err) =>
								console.error(err),
							)
							break
					}
					break
			}

			if ("disableAutoScrollRef" in chatState) {
				;(chatState as any).disableAutoScrollRef.current = false
			}
		},
		[
			currentSessionId,
			skycodeAsk,
			lastMessage,
			messages,
			clearInputState,
			handleSendMessage,
			startNewTask,
			chatState,
			backgroundCommandRunning,
			setSendingDisabled,
			setEnableButtons,
		],
	)

	return {
		handleSendMessage,
		executeButtonAction,
		startNewTask,
	}
}
