import type { WebviewMessage } from "@shared/WebviewMessage"
import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import { useEffect, useState } from "react"
import { PLATFORM_CONFIG } from "@/config/platform.config"
import { useI18n } from "@/i18n"

type Command = NonNullable<WebviewMessage["externalAccessCommand"]>
type Mode = NonNullable<Command["mode"]>
type Status = { running?: boolean; busy?: boolean; starting?: boolean; port?: number; mode?: string; activeMode?: Mode; preferredMode?: Mode; preferredPort?: number; autoConnect?: boolean; pairingPublished?: boolean; trusted?: boolean; delegated?: boolean; error?: boolean }

function send(action: Command["action"], options?: Pick<Command, "mode" | "port" | "autoConnect">) {
	PLATFORM_CONFIG.postMessage({ type: "externalAccessCommand", externalAccessCommand: { action, ...options } })
}

export default function ExternalAccessSection({ renderSectionHeader }: { renderSectionHeader: (tabId: string) => JSX.Element | null }) {
	const { locale } = useI18n()
	const ru = locale === "ru"
	const label = (en: string, russian: string) => ru ? russian : en
	const [state, setState] = useState<Status>({})
	const [draftMode, setMode] = useState<Mode>()
	const [draftPort, setPort] = useState<string>()
	const [draftAutoConnect, setAutoConnect] = useState<boolean>()
	const mode = state.running ? state.activeMode ?? state.preferredMode ?? "trusted" : draftMode ?? state.preferredMode ?? "trusted"
	const port = state.running ? String(state.port ?? 0) : draftPort ?? String(state.preferredPort ?? 0)
	const autoAllowed = mode === "trusted" || mode === "confirm"
	const autoConnect = autoAllowed && (state.running ? state.autoConnect === true : draftAutoConnect ?? state.autoConnect ?? false)
	const locked = state.running || state.busy || state.starting
	useEffect(() => {
		const receive = (event: MessageEvent) => {
			if (event.data?.type === "externalAccessState" && event.data.state) {
				setState(event.data.state)
				if (event.data.state.running) {
					setMode(undefined)
					setPort(undefined)
					setAutoConnect(undefined)
				}
			}
		}
		window.addEventListener("message", receive)
		send("status")
		const timer = setInterval(() => send("status"), 1500)
		return () => {
			window.removeEventListener("message", receive)
			clearInterval(timer)
		}
	}, [])
	const validPort = /^\d{1,5}$/.test(port) && Number(port) <= 65535
	const controlClass = "w-full rounded border border-[var(--vscode-input-border)] bg-[var(--vscode-input-background)] text-[var(--vscode-input-foreground)] p-2"
	return (
		<div className="flex flex-col gap-4 p-4">
			{renderSectionHeader("external-access")}
			<p className="m-0 text-sm opacity-80">{label("Allow a paired external client to control visible Skycode sessions. Off by default. The server only listens on the local computer.", "Разрешите сопряжённому внешнему клиенту управлять видимыми сессиями Skycode. По умолчанию выключено. Сервер доступен только на локальном компьютере.")}</p>
			<div className="flex flex-col gap-2 rounded border border-[var(--vscode-panel-border)] p-3">
				<div className="flex items-center gap-2">
					<span aria-hidden="true" className="inline-block size-2 rounded-full" style={{ backgroundColor: state.error ? "var(--vscode-errorForeground)" : state.busy ? "var(--vscode-editorWarning-foreground)" : state.running ? "var(--vscode-testing-iconPassed)" : "var(--vscode-descriptionForeground)" }} />
					<strong>{state.error ? label("Status unavailable", "Статус недоступен") : state.starting ? label("Connecting", "Подключение") : state.busy ? label("Busy", "Выполняется задача") : state.running ? label("Local server enabled", "Локальный сервер включён") : label("Disabled", "Выключено")}</strong>
				</div>
				{state.running && <div className="text-xs opacity-80">{state.pairingPublished ? label("Local API discovery details published. Authorized local clients can find this workspace.", "Данные локального API опубликованы. Авторизованные локальные клиенты могут найти проект.") : label("Manual pairing may be needed.", "Может потребоваться ручное сопряжение.")}</div>}
			</div>
			<label className="flex flex-col gap-1 text-sm">
				{label("Access mode", "Режим доступа")}
				<select className={controlClass} disabled={locked} value={mode} onChange={(event) => setMode(event.target.value as Mode)}>
					<option value="metadata">{label("Metadata only", "Только метаданные")}</option>
					<option value="analysis">{label("Text analysis only", "Только анализ текста")}</option>
					<option value="confirm">{label("Confirm each agent task", "Подтверждать каждую задачу")}</option>
					<option value="trusted">{label("Trusted session", "Доверенная сессия")}</option>
					<option value="full">{label("Full access (commands)", "Полный доступ (команды)")}</option>
				</select>
			</label>
			<p className="m-0 text-xs opacity-80">{label("Trusted mode requires a one-time local confirmation. Normal Skycode tool permissions still apply; this is not a sandbox.", "Доверенный режим требует однократного локального подтверждения. Обычные разрешения инструментов Skycode сохраняются; это не песочница.")}</p>
			{mode === "full" && <p className="m-0 text-xs" style={{ color: "var(--vscode-editorWarning-foreground)" }}>{label("The paired client can decide individual terminal approvals. Other approvals remain local. Commands run with your OS permissions.", "Сопряжённый клиент может подтверждать отдельные терминальные команды. Остальные разрешения остаются локальными. Команды выполняются с правами пользователя ОС.")}</p>}
			<label className="flex items-center gap-2 text-sm">
				<input type="checkbox" checked={autoConnect} disabled={locked || !autoAllowed} onChange={(event) => setAutoConnect(event.target.checked)} />
				{label("Start the local API when this workspace opens", "Запускать локальный API при открытии проекта")}
			</label>
			{mode === "full" && <p className="m-0 text-xs opacity-80">{label("Full access requires a new local confirmation after restarting.", "Полный доступ после перезапуска требует нового локального подтверждения.")}</p>}
			<div className="flex flex-wrap gap-2">
				<VSCodeButton disabled={locked || !validPort} onClick={() => send("start", { mode, port: Number(port), autoConnect })}>{label("Enable API", "Включить API")}</VSCodeButton>
				<VSCodeButton appearance="secondary" disabled={!state.running && !state.autoConnect} onClick={() => send("stop")}>{label("Disable API", "Выключить API")}</VSCodeButton>
			</div>
			<details className="border-t border-[var(--vscode-panel-border)] pt-4">
				<summary className="cursor-pointer text-sm">{label("Advanced connection settings", "Дополнительные настройки подключения")}</summary>
				<div className="flex flex-col gap-2 pt-3">
				<label className="flex flex-col gap-1 text-sm">
					{label("Port (0 = automatic)", "Порт (0 — автоматически)")}
					<input className={controlClass} type="number" min={0} max={65535} disabled={locked} value={port} onChange={(event) => setPort(event.target.value)} />
				</label>
				{state.running && <span className="text-xs opacity-80">http://127.0.0.1:{state.port}</span>}
				<p className="m-0 text-xs opacity-80">{label("Optional manual export for external clients. Never paste tokens into a chat.", "Необязательный ручной экспорт для внешних клиентов. Не вставляйте токены в чат.")}</p>
				<div className="flex flex-wrap gap-2">
					<VSCodeButton appearance="secondary" disabled={!state.running} onClick={() => send("copy")}>{label("Copy connection details", "Копировать данные")}</VSCodeButton>
					<VSCodeButton appearance="secondary" disabled={!state.running} onClick={() => send("save")}>{label("Save connection file", "Сохранить файл сопряжения")}</VSCodeButton>
				</div>
				</div>
			</details>
		</div>
	)
}
