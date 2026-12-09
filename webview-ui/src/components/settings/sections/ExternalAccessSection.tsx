import type { EmbeddedAccessStatus, WebviewMessage } from "@shared/WebviewMessage"
import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import { useEffect, useState } from "react"
import { PLATFORM_CONFIG } from "@/config/platform.config"
import { useI18n } from "@/i18n"

type Command = NonNullable<WebviewMessage["externalAccessCommand"]>
type Mode = NonNullable<Command["mode"]>
type Load = { activeRequests: number; queuedRequests: number; activeEstimatedTokens: number; queuedEstimatedTokens: number; tokenBudget: number; currentLimit: number; maxLimit: number; adaptive: boolean }
type EngineStatus = { available: boolean; embedded: true; error?: boolean; standalone?: { running: boolean; granted: boolean; managed?: boolean; busy?: boolean; busyReasons?: string[]; llmLoad?: Load } }
type Status = { embeddedAccess?: EmbeddedAccessStatus; engine?: EngineStatus; running?: boolean; busy?: boolean; starting?: boolean; port?: number; mode?: string; activeMode?: Mode; preferredMode?: Mode; preferredPort?: number; autoConnect?: boolean; pairingPublished?: boolean; trusted?: boolean; delegated?: boolean; error?: boolean }

function send(action: Command["action"], options?: Pick<Command, "mode" | "port" | "autoConnect" | "requiresLaunchApproval" | "delegatesApprovals">) {
	PLATFORM_CONFIG.postMessage({ type: "externalAccessCommand", externalAccessCommand: { action, ...options } })
}

export default function ExternalAccessSection({ renderSectionHeader }: { renderSectionHeader: (tabId: string) => JSX.Element | null }) {
	const { locale, t } = useI18n()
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
	const embedded = state.embeddedAccess
	const embeddedActive = !!embedded && embedded.state !== "closed"
	const locked = state.running || state.busy || state.starting || embeddedActive
	const browser = typeof document !== "undefined" && document.body?.hasAttribute("data-skycode-engine")
	useEffect(() => {
		if (browser) return
		let lastResponse = Date.now()
		const receive = (event: MessageEvent) => {
			if (event.data?.type === "externalAccessState" && event.data.state) {
				lastResponse = Date.now()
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
		const timer = setInterval(() => {
			if (Date.now() - lastResponse > 6000) setState(previous => previous.error ? previous : { ...previous, error: true })
			send("status")
		}, 1500)
		return () => {
			window.removeEventListener("message", receive)
			clearInterval(timer)
		}
	}, [browser])
	const engine = state.engine
	const standalone = engine?.standalone
	const load = standalone?.running ? standalone.llmLoad : undefined
	const number = (value: number) => value.toLocaleString(locale)
	const knownReasons = new Set(["external-agent", "owner-client", "background-command", "cancelling", "materializing", "tab-running", "tab-queued", "tab-awaiting"])
	const reasons = standalone?.busyReasons?.filter(reason => knownReasons.has(reason)) ?? []
	// An open owner browser blocks shutdown, but is not an active engineering task.
	const browserOpen = reasons.includes("owner-client")
	const taskBusy = !!standalone?.busy && (!browserOpen || reasons.some(reason => reason !== "owner-client") || !!load?.activeRequests || !!load?.queuedRequests)
	const validPort = /^\d{1,5}$/.test(port) && Number(port) <= 65535
	const controlClass = "w-full rounded border border-[var(--vscode-input-border)] bg-[var(--vscode-input-background)] text-[var(--vscode-input-foreground)] p-2"
	if (browser) return (
		<div className="flex flex-col gap-4 p-4">
			{renderSectionHeader("external-access")}
			<p className="m-0 text-sm opacity-80">{t("engine.browserNotice")}</p>
		</div>
	)
	const accessStatus = state.error ? label("Status unavailable", "Статус недоступен")
		: state.starting ? label("Enabling access…", "Разрешаем доступ…")
		: state.busy ? label("Task running", "Выполняется задача")
		: state.running ? label("Access enabled", "Доступ разрешён")
		: !engine ? t("engine.loading") : label("Access disabled", "Доступ закрыт")
	const standaloneStatus = engine?.error || state.error ? t("engine.statusError")
		: !engine ? t("engine.loading") : !engine.available ? t("engine.unavailable")
		: !standalone ? t("engine.statusError") : !standalone.running ? t("engine.stopped")
		: taskBusy ? t("engine.busy") : browserOpen ? label("Running · Idle (browser open)", "Запущен · Свободен (браузер открыт)") : t("engine.idle")
	const descriptions: Record<Mode, string> = {
		metadata: label("The client can inspect connection and workspace metadata only.", "Клиенту доступны только сведения о подключении и проекте."),
		analysis: label("The client can analyze text without launching engineering tasks.", "Клиент может анализировать текст без запуска инженерных задач."),
		confirm: label("Confirm each new agent task locally. Skycode tool permissions still apply.", "Каждую новую задачу нужно подтвердить в Skycode. Разрешения инструментов сохраняются."),
		trusted: label("Confirm access once per session. Individual tools follow your Skycode permissions.", "Подтвердите доступ один раз за сессию. Инструменты работают по вашим разрешениям Skycode."),
		full: label("The external client can also approve terminal commands. Other approvals remain local. Commands run with your OS permissions; access must be confirmed after restart.", "Внешний клиент может подтверждать команды терминала. Остальные разрешения остаются локальными. Команды выполняются с вашими правами ОС. После перезапуска требуется подтверждение."),
	}
	const embeddedLabel = state.error || !embedded ? label("Status unavailable", "Статус недоступен")
		: embedded.state === "mcp" ? label("MCP access enabled", "Доступ MCP разрешён")
		: embedded.state === "browser" ? label("Browser access only", "Доступ только из браузера")
		: embedded.state === "starting" ? label("Connecting…", "Подключение…")
		: embedded.state === "stopping" ? label("Disconnecting…", "Отключение…")
		: label("Access disabled", "Доступ закрыт")
	const canConnectEmbedded = embedded?.state === "closed" && engine?.available && !engine.error && !state.error && !standalone?.running && !state.running && !state.starting && !state.busy
	const canStopEmbedded = !state.error && (embedded?.state === "mcp" || embedded?.state === "browser") && !embedded.busy
	const canManage = engine?.available && !engine.error && !state.error && standalone?.running && standalone.managed
	return (
		<div className="flex flex-col gap-4 p-4">
			{renderSectionHeader("external-access")}
			<div className="flex items-center gap-2 text-sm">
				<span aria-hidden="true" className="inline-block size-2 rounded-full" style={{ backgroundColor: "var(--vscode-testing-iconPassed)" }} />
				<span>{t("engine.embedded")}</span>
			</div>
			<section className="flex flex-col gap-3 rounded border border-[var(--vscode-panel-border)] p-3">
				<h3 className="m-0 text-sm font-semibold">{t("engine.externalAccess")} · MCP (v2)</h3>
				<p className="m-0 text-xs opacity-80">{label("Connect external agents to this editor. Paired clients can launch tasks without further confirmation by default; existing tool permissions apply.", "Подключение внешних агентов к этому редактору. По умолчанию подключённые клиенты запускают задачи без повторного подтверждения; действуют обычные разрешения инструментов.")}</p>
				<div role="status" className="flex items-center gap-2">
					<span aria-hidden="true" className="inline-block size-2 rounded-full" style={{ backgroundColor: state.error || !embedded ? "var(--vscode-errorForeground)" : embedded.busy ? "var(--vscode-editorWarning-foreground)" : embeddedActive ? "var(--vscode-testing-iconPassed)" : "var(--vscode-descriptionForeground)" }} />
					<strong>{embeddedLabel}</strong>
				</div>
				<label className="flex items-center gap-2 text-sm">
					<input type="checkbox" checked={embedded?.requiresLaunchApproval === true} disabled={embedded?.state !== "closed" || !!state.error} onChange={(event) => send("embedded-launch-approval", { requiresLaunchApproval: event.target.checked })} />
					{label("Confirm each external task launch", "Подтверждать запуск каждой внешней задачи")}
				</label>
				<label className="flex items-center gap-2 text-sm">
					<input type="checkbox" checked={embedded?.autoConnect === true} disabled={embedded?.state !== "closed" || !!state.error} onChange={(event) => send("embedded-auto-connect", { autoConnect: event.target.checked })} />
					{label("Connect automatically for this workspace", "Автоматически подключать MCP для этого проекта")}
				</label>
				<label className="flex items-center gap-2 text-sm">
					<input type="checkbox" checked={embedded?.delegatesApprovals === true} disabled={embedded?.state !== "closed" || !!state.error} onChange={(event) => send("embedded-delegate", { delegatesApprovals: event.target.checked })} />
					{label("Allow the external client to confirm individual terminal commands", "Разрешить внешнему агенту подтверждать отдельные команды терминала")}
				</label>
				{embeddedActive && <p className="m-0 text-xs opacity-80">{label("Disconnect to change MCP permissions. Disconnect disables automatic startup.", "Отключите MCP, чтобы изменить разрешения. Отключение отменяет автоматический запуск.")}</p>}
				{embedded?.busy && (embedded.state === "mcp" || embedded.state === "browser") && <p className="m-0 text-xs opacity-80">{label("Finish active tasks and close the Engine browser before disconnecting.", "Перед отключением завершите активные задачи и закройте браузер ядра.")}</p>}
				{embeddedActive ? <VSCodeButton appearance="secondary" disabled={!canStopEmbedded} onClick={() => send("embedded-stop")}>{label("Disconnect", "Отключить")}</VSCodeButton>
					: <VSCodeButton disabled={!canConnectEmbedded} onClick={() => send("embedded-connect")}>{label("Connect MCP", "Подключить MCP")}</VSCodeButton>}
				{!embeddedActive && standalone?.running && <p className="m-0 text-xs opacity-80">{label("Stop the standalone Engine before connecting the editor.", "Перед подключением редактора остановите автономное ядро.")}</p>}
			</section>
			<details open={!!state.running || !!state.autoConnect} className="rounded border border-[var(--vscode-panel-border)] p-3">
				<summary className="cursor-pointer text-sm font-semibold">{label("Legacy HTTP access (v1)", "Прежний HTTP-доступ (v1)")} · {accessStatus}</summary>
				<div className="flex flex-col gap-3 pt-3">
				<p className="m-0 text-xs opacity-80">{label("Let external clients such as ChatGPT or Codex through a local bridge use Skycode in this editor. Access is local and disabled by default.", "Разрешите внешним клиентам, например ChatGPT или Codex через локальный мост, работать со Skycode в этом редакторе. Доступ только локальный и по умолчанию закрыт.")}</p>
				<div role="status" className="flex items-center gap-2">
					<span aria-hidden="true" className="inline-block size-2 rounded-full" style={{ backgroundColor: state.error ? "var(--vscode-errorForeground)" : state.busy || state.starting ? "var(--vscode-editorWarning-foreground)" : state.running ? "var(--vscode-testing-iconPassed)" : "var(--vscode-descriptionForeground)" }} />
					<strong>{accessStatus}</strong>
				</div>
				{state.running && !state.pairingPublished && <p className="m-0 text-xs opacity-80">{label("Manual pairing may be needed. See connection settings below.", "Может потребоваться ручное подключение. См. настройки подключения ниже.")}</p>}
				<label className="flex flex-col gap-1 text-sm">
					{label("External agent permissions", "Права внешнего агента")}
					<select className={controlClass} disabled={locked} value={mode} onChange={(event) => setMode(event.target.value as Mode)}>
						<option value="metadata">{label("Connection information only", "Только сведения о подключении")}</option>
						<option value="analysis">{label("Text analysis only", "Только анализ текста")}</option>
						<option value="confirm">{label("Confirm each task", "Работа с подтверждением задач")}</option>
						<option value="trusted">{label("Trusted agent session", "Доверенная работа агента")}</option>
						<option value="full">{label("Agent with command approvals", "Работа агента и разрешение команд")}</option>
					</select>
				</label>
				<p className="m-0 text-xs" style={mode === "full" ? { color: "var(--vscode-editorWarning-foreground)" } : undefined}>{descriptions[mode]}</p>
				{autoAllowed && <label className="flex items-center gap-2 text-sm">
					<input type="checkbox" checked={autoConnect} disabled={locked} onChange={(event) => setAutoConnect(event.target.checked)} />
					{label("Allow access when opening this project", "Разрешать доступ при открытии проекта")}
				</label>}
				<div className="flex flex-wrap gap-2">
					{state.running || state.autoConnect ? <VSCodeButton appearance="secondary" onClick={() => send("stop")}>{label("Revoke access", "Закрыть доступ")}</VSCodeButton>
						: <VSCodeButton disabled={!engine || state.error || locked || !validPort} onClick={() => send("start", { mode, port: Number(port), autoConnect })}>{label("Allow connection", "Разрешить подключение")}</VSCodeButton>}
				</div>
				</div>
			</details>
			<section className="flex flex-col gap-3 rounded border border-[var(--vscode-panel-border)] p-3">
				<h3 className="m-0 text-sm font-semibold">{t("engine.standalone")}</h3>
				<p className="m-0 text-xs opacity-80">{label("Use Skycode independently, even when VS Code is closed.", "Работа Skycode независимо от редактора, даже когда VS Code закрыт.")}</p>
				<div role="status" className="flex items-center gap-2">
					<span aria-hidden="true" className="inline-block size-2 rounded-full" style={{ backgroundColor: engine?.error || state.error ? "var(--vscode-errorForeground)" : taskBusy ? "var(--vscode-editorWarning-foreground)" : standalone?.running ? "var(--vscode-testing-iconPassed)" : "var(--vscode-descriptionForeground)" }} />
					<strong>{standaloneStatus}</strong>
				</div>
				{standalone?.running && <span className="text-xs opacity-80">{t(standalone.managed ? "engine.managed" : "engine.manual")}</span>}
				{standalone?.running && <div className="flex flex-wrap gap-2">
					<VSCodeButton disabled={!canManage} onClick={() => send("standalone-open")}>{label("Open", "Открыть")}</VSCodeButton>
					<VSCodeButton appearance="secondary" disabled={!canManage || standalone.busy} onClick={() => send("standalone-stop")}>{label("Stop", "Остановить")}</VSCodeButton>
				</div>}
				{browserOpen && !taskBusy && !state.error && <p className="m-0 text-xs opacity-80">{label("Close the Engine browser tab before stopping it.", "Чтобы остановить ядро, закройте его вкладку в браузере.")}</p>}
				{standalone && (!standalone.running || !standalone.managed) && <p className="m-0 text-xs opacity-80">{label("Use the local Engine Manager to launch or manage the independent engine.", "Для запуска и управления используйте локальный Engine Manager.")}</p>}
			</section>
			<details className="border-t border-[var(--vscode-panel-border)] pt-3">
				<summary className="cursor-pointer text-sm">{label("Diagnostics", "Диагностика")}</summary>
				<div className="flex flex-col gap-2 pt-3">
					{reasons.length > 0 && <p className="m-0 text-xs opacity-80">{reasons.map(reason => t("engine.reason." + reason)).join(", ")}</p>}
					{load ? <dl className="m-0 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-xs">
						<dt>{t("engine.activeRequests")}</dt><dd className="m-0 text-right">{number(load.activeRequests)}</dd>
						<dt>{t("engine.queuedRequests")}</dt><dd className="m-0 text-right">{number(load.queuedRequests)}</dd>
						<dt>{t("engine.limit")}</dt><dd className="m-0 text-right">{number(load.currentLimit)} / {number(load.maxLimit)}</dd>
						<dt>{t("engine.activeTokens")}</dt><dd className="m-0 text-right">{number(load.activeEstimatedTokens)} / {number(load.tokenBudget)}</dd>
						<dt>{t("engine.queuedTokens")}</dt><dd className="m-0 text-right">{number(load.queuedEstimatedTokens)}</dd>
						<dt>{t("engine.adaptive")}</dt><dd className="m-0 text-right">{t(load.adaptive ? "engine.enabled" : "engine.disabled")}</dd>
					</dl> : <span className="text-xs opacity-80">{t("engine.metricsUnavailable")}</span>}
					<p className="m-0 text-xs opacity-80">{label("These metrics refer to the standalone engine, not the editor session.", "Эти показатели относятся к автономному ядру, а не к сессии редактора.")}</p>
				</div>
			</details>
			<details className="border-t border-[var(--vscode-panel-border)] pt-3">
				<summary className="cursor-pointer text-sm">{label("Legacy HTTP connection settings", "Настройки прежнего HTTP-подключения")}</summary>
				<div className="flex flex-col gap-2 pt-3">
					<label className="flex flex-col gap-1 text-sm">
						{label("Port (0 = automatic)", "Порт (0 — автоматически)")}
						<input className={controlClass} type="number" min={0} max={65535} disabled={locked} value={port} onChange={(event) => setPort(event.target.value)} />
					</label>
					{state.running && <span className="text-xs opacity-80">http://127.0.0.1:{state.port}</span>}
					<p className="m-0 text-xs opacity-80">{label("Optional manual export for external clients. Never paste tokens into a chat.", "Необязательный ручной экспорт для внешних клиентов. Не вставляйте токены в чат.")}</p>
					<div className="flex flex-wrap gap-2">
						<VSCodeButton appearance="secondary" disabled={!state.running} onClick={() => send("copy")}>{label("Copy connection details", "Копировать данные подключения")}</VSCodeButton>
						<VSCodeButton appearance="secondary" disabled={!state.running} onClick={() => send("save")}>{label("Save connection file", "Сохранить файл подключения")}</VSCodeButton>
					</div>
				</div>
			</details>
		</div>
	)
}
