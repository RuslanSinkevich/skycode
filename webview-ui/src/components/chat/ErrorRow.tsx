import { SkycodeMessage } from "@shared/ExtensionMessage"
import { getPendingEditConflictFile } from "@shared/pendingEditConflict"
import { TriangleAlertIcon } from "lucide-react"
import { memo } from "react"
import { useI18n } from "@/i18n"
import { SkycodeError, SkycodeErrorType } from "../../../../src/services/error/SkycodeError"

const _errorColor = "var(--vscode-errorForeground)"

interface ErrorRowProps {
	message: SkycodeMessage
	errorType: "error" | "mistake_limit_reached" | "diff_error" | "skycodeignore_error"
	apiRequestFailedMessage?: string
	apiReqStreamingFailedMessage?: string
}

const ErrorRow = memo(({ message, errorType, apiRequestFailedMessage, apiReqStreamingFailedMessage }: ErrorRowProps) => {
	const { t } = useI18n()
	const rawApiError = apiRequestFailedMessage || apiReqStreamingFailedMessage

	const renderErrorContent = () => {
		switch (errorType) {
			case "error":
			case "mistake_limit_reached":
				// Handle API request errors with special error parsing
				if (rawApiError) {
					// FIXME: SkycodeError parsing should not be applied to non-Skycode providers, but it seems we're using skycodeErrorMessage below in the default error display
					const skycodeError = SkycodeError.parse(rawApiError)
					const errorMessage = skycodeError?._error?.message || skycodeError?.message || rawApiError
					const requestId = skycodeError?._error?.request_id
					const providerId = skycodeError?.providerId || skycodeError?._error?.providerId
					const errorCode = skycodeError?._error?.code

					if (skycodeError?.isErrorType(SkycodeErrorType.RateLimit)) {
						return (
							<p className="m-0 whitespace-pre-wrap text-error wrap-anywhere">
								{errorMessage}
								{requestId && (
									<div>
										{t("chat.requestId")}: {requestId}
									</div>
								)}
							</p>
						)
					}

					return (
						<p className="m-0 whitespace-pre-wrap text-error wrap-anywhere flex flex-col gap-3">
							{/* Display the well-formatted error extracted from the SkycodeError instance */}

							<header>
								{providerId && <span className="uppercase">[{providerId}] </span>}
								{errorCode && <span>{errorCode}</span>}
								{errorMessage}
								{requestId && (
									<div>
										{t("chat.requestId")}: {requestId}
									</div>
								)}
							</header>

							{/* Windows Powershell Issue */}
							{errorMessage?.toLowerCase()?.includes("powershell") && (
								<div>{t("chat.windowsPowershellIssue")}</div>
							)}

							{/* Display raw API error if different from parsed error message */}
							{errorMessage !== rawApiError && <div>{rawApiError}</div>}

							<div>
								<span className="mb-4 text-description">({t("chat.clickRetryBelow")})</span>
							</div>
						</p>
					)
				}

				// An expected ownership guard is a warning in the UI, not a failed API request.
				if (errorType === "error") {
					const file = getPendingEditConflictFile(message.text)
					if (file) {
						return (
							<div className="flex items-start gap-2 p-2 rounded text-xs bg-quote text-foreground">
								<TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0 text-description" />
								<div className="min-w-0 wrap-anywhere">
									<code>{file}</code>
									<div className="mt-1 text-description">{t("chat.pendingEditConflict")}</div>
								</div>
							</div>
						)
					}
				}

				// Regular error message
				return <p className="m-0 mt-4 whitespace-pre-wrap text-error wrap-anywhere">{message.text}</p>

			case "diff_error":
				return (
					<div className="flex flex-col p-2 rounded text-xs opacity-80 bg-quote text-foreground">
						<div>{t("chat.searchPatternNoMatchRetrying")}</div>
					</div>
				)

			case "skycodeignore_error":
				return (
					<div className="flex flex-col p-2 rounded text-xs opacity-80 bg-quote text-foreground">
						<div>
							{t("chat.skycodeTriedToAccess")} <code>{message.text}</code> {t("chat.blockedBySkycodeignore")}{" "}
							<code>.skycodeignore</code> {t("chat.fileWord")}
						</div>
					</div>
				)

			default:
				return null
		}
	}

	// For diff_error and skycodeignore_error, we don't show the header separately
	if (errorType === "diff_error" || errorType === "skycodeignore_error") {
		return renderErrorContent()
	}

	// For other error types, show header + content
	return renderErrorContent()
})

export default ErrorRow
