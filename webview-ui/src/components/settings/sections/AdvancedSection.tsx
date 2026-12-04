import { memo, ReactNode } from "react"
import { useI18n } from "@/i18n"
import Section from "../Section"
import AgentBlock from "./advanced/AgentBlock"
import SessionBudgetBlock from "./advanced/SessionBudgetBlock"

interface AdvancedSectionProps {
	renderSectionHeader: (tabId: string) => JSX.Element | null
}

const GroupHeader = ({ children }: { children: ReactNode }) => (
	<h4 className="text-xs uppercase font-semibold tracking-wide text-(--vscode-descriptionForeground) m-0 pb-1 border-0 border-b border-solid border-(--vscode-panel-border)">
		{children}
	</h4>
)

/** Agent behavior and session limits. */
const AdvancedSection = ({ renderSectionHeader }: AdvancedSectionProps) => {
	const { t } = useI18n()

	return (
		<div>
			{renderSectionHeader("advanced")}
			<Section>

				<div className="flex flex-col gap-3 mt-2" data-testid="advanced-group-sessionBudget">
					<GroupHeader>{t("settings.advanced.group.sessionBudget")}</GroupHeader>
					<SessionBudgetBlock />
				</div>



				<div className="flex flex-col gap-3 mt-4 mb-5" data-testid="advanced-group-agent">
					<GroupHeader>{t("settings.advanced.group.agent")}</GroupHeader>
					<AgentBlock />
				</div>
			</Section>
		</div>
	)
}

export default memo(AdvancedSection)
