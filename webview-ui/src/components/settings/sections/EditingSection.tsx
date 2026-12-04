import { UpdateSettingsRequest } from "@shared/proto/skycode/state"
import { StateServiceClient } from "@/services/grpc-client"
import { VSCodeCheckbox, VSCodeDropdown, VSCodeOption } from "@vscode/webview-ui-toolkit/react"
import { memo } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useI18n } from "@/i18n"
import Section from "../Section"
import { updateSetting } from "../utils/settingsHandlers"

interface EditingSectionProps {
	renderSectionHeader: (tabId: string) => JSX.Element | null
}

const EditingSection = ({ renderSectionHeader }: EditingSectionProps) => {
	const { t } = useI18n()
	const {
		backgroundEditEnabled,
		validateSyntaxBeforeApply,
		blockOnSyntaxErrors,
	} = useExtensionState()

	return (
		<div>
			{renderSectionHeader("editing")}
			<Section>
				<div style={{ marginBottom: 20 }}>
					{/* Background Edit */}
					<div className="mt-2.5">
						<VSCodeCheckbox
							checked={backgroundEditEnabled}
							onChange={(e: any) => {
								const checked = e.target.checked === true
								updateSetting("backgroundEditEnabled", checked)
							}}>
							{t("features.backgroundEdit")}
						</VSCodeCheckbox>
						<p className="text-xs">
							<span className="text-error">{t("features.experimental")}: </span>
							<span className="text-description">{t("features.backgroundEditDescription")}</span>
						</p>
					</div>

					{/* Edit Tools Settings */}
					<div
						className="relative p-3 mt-3 rounded-md"
						style={{
							border: "1px solid var(--vscode-widget-border)",
						}}>
						<label className="block font-semibold mb-2" htmlFor="patch-syntax-policy">{t("features.validateSyntaxBeforeApply")}</label>
						<VSCodeDropdown
							id="patch-syntax-policy"
							currentValue={!validateSyntaxBeforeApply ? "off" : blockOnSyntaxErrors ? "block" : "warn"}
							onChange={(e: any) => {
								const policy = e.target.currentValue
								void StateServiceClient.updateSettings(UpdateSettingsRequest.create({
									validateSyntaxBeforeApply: policy !== "off",
									blockOnSyntaxErrors: policy === "block",
								})).catch(console.error)
							}}>
							<VSCodeOption value="off">{t("features.syntaxOff")}</VSCodeOption>
							<VSCodeOption value="warn">{t("features.syntaxWarn")}</VSCodeOption>
							<VSCodeOption value="block">{t("features.syntaxBlock")}</VSCodeOption>
						</VSCodeDropdown>
						<p className="text-xs text-(--vscode-descriptionForeground)">{t("features.validateSyntaxBeforeApplyDescription")}</p>
					</div>
				</div>
			</Section>
		</div>
	)
}

export default memo(EditingSection)
