import { FolderIcon, TriangleAlertIcon } from "lucide-react"
import { memo } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useI18n } from "@/i18n"

// [SKYCODE] К какому проекту привязана вкладка: имя папки у поля ввода, полный путь в подсказке.
// Если задача вкладки начата в другой папке, чем открыта в этом окне, значок предупреждает:
// агент работает с файлами той, другой папки.

function folderName(p: string): string {
	return (
		p
			.replace(/[\\/]+$/, "")
			.split(/[\\/]/)
			.pop() || p
	)
}

function samePath(a: string, b: string): boolean {
	const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
	return norm(a) === norm(b)
}

const ProjectBadge = () => {
	const { t } = useI18n()
	const { taskCwd, workspaceCwd } = useExtensionState()
	const folder = taskCwd || workspaceCwd
	if (!folder) {
		return null
	}
	const mismatch = !!taskCwd && !!workspaceCwd && !samePath(taskCwd, workspaceCwd)
	const title = mismatch
		? t("chat.projectMismatch", { task: taskCwd ?? "", window: workspaceCwd ?? "" })
		: t("chat.projectBound", { path: folder })

	return (
		<span
			className="inline-flex items-center gap-1 min-w-0 max-w-[140px] text-[11px] opacity-70 hover:opacity-100"
			data-testid="project-badge"
			style={mismatch ? { color: "var(--vscode-editorWarning-foreground)", opacity: 1 } : undefined}
			title={title}>
			{mismatch ? <TriangleAlertIcon className="shrink-0" size={11} /> : <FolderIcon className="shrink-0" size={11} />}
			<span className="truncate">{folderName(folder)}</span>
		</span>
	)
}

export default memo(ProjectBadge)
