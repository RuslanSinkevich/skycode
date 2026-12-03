import { parseContextTrimSayPayload } from "@shared/contextTrim"
import type { SkycodeMessage } from "@shared/ExtensionMessage"
import { Int64Request } from "@shared/proto/skycode/common"
import { ChevronDownIcon, ChevronRightIcon, ScissorsIcon } from "lucide-react"
import { memo, useState } from "react"
import { useI18n } from "@/i18n"
import { FileServiceClient } from "@/services/grpc-client"

// [SKYCODE] Служебная строка подрезки контекста (say "context_trim"): сколько освобождено и что убрано.
// По образцу строки памяти, но тише: это фоновая уборка, а не действие агента. Клик раскрывает
// список блоков с причинами, «Вернуть» снимает всю пачку.

function formatTokens(tokens: number, thousands: string): string {
	return tokens >= 1000 ? `${Math.round(tokens / 100) / 10} ${thousands}` : String(tokens)
}

function shortTarget(tool: string, target: string): string {
	if (!target) {
		return tool
	}
	if (tool === "read_file") {
		return target.replace(/\\/g, "/").split("/").pop() || target
	}
	return target.length > 40 ? `${target.slice(0, 40)}…` : target
}

const ContextTrimRow = ({ message }: { message: SkycodeMessage }) => {
	const { t } = useI18n()
	const [pending, setPending] = useState(false)
	const [expanded, setExpanded] = useState(false)
	const payload = parseContextTrimSayPayload(message.text)
	if (!payload || payload.items.length === 0) {
		return null
	}

	const undone = payload.undone === true
	const names = [...new Set(payload.items.map((i) => shortTarget(i.tool, i.target)))]
	const summary = names.slice(0, 3).join(", ") + (names.length > 3 ? ` +${names.length - 3}` : "")

	const restore = (e: React.MouseEvent) => {
		e.stopPropagation()
		if (pending || undone) {
			return
		}
		setPending(true)
		FileServiceClient.undoContextTrim(Int64Request.create({ value: message.ts }))
			.catch((err) => console.error("Failed to restore context trim:", err))
			.finally(() => setPending(false))
	}

	return (
		<div className="my-1 text-[12px] text-description">
			<div
				className="flex items-center gap-1.5 px-1 py-0.5 cursor-pointer select-none hover:text-foreground"
				onClick={() => setExpanded((v) => !v)}
				role="button"
				title={t("contextTrim.row.toggle")}>
				{expanded ? (
					<ChevronDownIcon className="shrink-0" size={12} />
				) : (
					<ChevronRightIcon className="shrink-0" size={12} />
				)}
				<ScissorsIcon className="shrink-0" size={12} />
				<span className="shrink-0 font-medium">{t("contextTrim.row.label")}</span>
				<span className={`min-w-0 truncate ${undone ? "line-through opacity-60" : ""}`}>
					· {t("contextTrim.row.freed", { tokens: formatTokens(payload.savedTokens, t("contextTrim.row.thousands")) })}{" "}
					{summary}
				</span>
				<span className="ml-auto shrink-0 text-[11px]">
					{undone ? (
						<span className="opacity-60">{t("contextTrim.row.restored")}</span>
					) : (
						<button
							className="bg-transparent border-0 p-0 cursor-pointer text-(--vscode-textLink-foreground) hover:underline disabled:opacity-50"
							disabled={pending}
							onClick={restore}
							type="button">
							{t("contextTrim.row.restore")}
						</button>
					)}
				</span>
			</div>
			{expanded && (
				<ul className="m-0 mt-0.5 pl-7 list-none">
					{payload.items.map((item, i) => (
						<li className="py-px" key={`${item.tool}-${item.target}-${i}`}>
							<div className="flex gap-2">
								<span className="min-w-0 truncate font-mono">
									{item.tool} {item.target}
								</span>
								<span className="shrink-0 opacity-70">
									{formatTokens(item.tokens, t("contextTrim.row.thousands"))} · {t(`contextTrim.rule.${item.rule}`)}
								</span>
							</div>
							{/* [SKYCODE] Заметка агента: что он оставил себе вместо убранного блока */}
							{item.note && <div className="pl-2 opacity-70 italic break-words">«{item.note}»</div>}
						</li>
					))}
				</ul>
			)}
		</div>
	)
}

export default memo(ContextTrimRow)
