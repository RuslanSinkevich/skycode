import { VSCodeCheckbox, VSCodeDropdown, VSCodeOption } from "@vscode/webview-ui-toolkit/react"
import { memo } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useI18n } from "@/i18n"
import Section from "../Section"
import { updateSetting } from "../utils/settingsHandlers"

interface ContextSectionProps {
	renderSectionHeader: (tabId: string) => JSX.Element | null
}

const ContextSection = ({ renderSectionHeader }: ContextSectionProps) => {
	const { t } = useI18n()
	const { useAutoCondense, focusChainSettings, contextTrim } = useExtensionState()

	return (
		<div>
			{renderSectionHeader("context")}
			<Section>
				<div style={{ marginBottom: 20 }}>
					{/* Auto-Condense */}
					<div>
						<VSCodeCheckbox
							checked={useAutoCondense}
							onChange={(e: any) => {
								const checked = e.target.checked === true
								updateSetting("useAutoCondense", checked)
							}}>
							{t("features.autoCondense")}
						</VSCodeCheckbox>
						<p className="text-xs text-(--vscode-descriptionForeground)">{t("features.autoCondenseDescription")}</p>
					</div>

					{/* [SKYCODE] Context trim: auto — правила и сам агент (метки, список, release); rules — только правила */}
					<div style={{ marginTop: 10 }}>
						<label className="block mb-1" htmlFor="context-trim-mode">
							{t("features.contextTrim")}
						</label>
						<VSCodeDropdown
							currentValue={contextTrim ?? "auto"}
							id="context-trim-mode"
							onChange={(e: any) => updateSetting("contextTrim", e.target.currentValue)}>
							<VSCodeOption value="auto">{t("features.contextTrim.auto")}</VSCodeOption>
							<VSCodeOption value="rules">{t("features.contextTrim.rules")}</VSCodeOption>
							<VSCodeOption value="off">{t("features.contextTrim.off")}</VSCodeOption>
						</VSCodeDropdown>
						<p className="text-xs text-(--vscode-descriptionForeground)">{t("features.contextTrimDescription")}</p>
					</div>

					{/* Focus Chain */}
					<div style={{ marginTop: 10 }}>
						<VSCodeCheckbox
							checked={focusChainSettings?.enabled || false}
							onChange={(e: any) => {
								const checked = e.target.checked === true
								updateSetting("focusChainSettings", { ...focusChainSettings, enabled: checked })
							}}>
							{t("features.focusChain")}
						</VSCodeCheckbox>
						<p className="text-xs text-(--vscode-descriptionForeground)">{t("features.focusChainDescription")}</p>
					</div>
				</div>
			</Section>
		</div>
	)
}

export default memo(ContextSection)
