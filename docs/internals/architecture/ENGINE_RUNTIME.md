# Engine runtime — архитектура и границы текущей реализации

Архитектура опубликованной редакции Skycode 0.6.13 (2026-12-09). Релиз не означает завершения всех эксплуатационных испытаний. Приёмка и живые испытания — [CURRENT_WORK.md](../CURRENT_WORK.md).

## Один Core, разные хосты

```mermaid
flowchart LR
  VS["VS Code webview"] <-->|"ProtoBus / postMessage"| E["Embedded Controller"]
  EB["Браузер embedded"] <-->|"ProtoBus / WebSocket"| E
  SB["Браузер standalone"] <-->|"ProtoBus / WebSocket"| S["Standalone Controller"]
  C["MCP / внешний клиент"] -->|выбранный хост| E
  C -->|альтернатива| S
  E --> L["Провайдер LLM / инструменты"]
  S --> L
```

Embedded использует контроллер открытого VS Code. Standalone — отдельный Node.js-процесс; браузер не является процессом исполнения агента. Эти экземпляры не являются одним общим хранилищем сессий. Не обещать синхронизацию между двумя разными хостами. Предпочитать paired embedded; standalone нужен при независимом запуске. Действующие проверки pairing уменьшают риск двух хостов, но не являются общей атомарной блокировкой всех способов запуска.

## Компоненты и источники

| Ответственность | Исходник |
|---|---|
| CLI и локальный запуск | src/engine/EngineCli.ts |
| Standalone runtime | src/engine/StandaloneEngine.ts |
| Управление экземпляром, локальный UI receipt | src/engine/EngineManager.ts |
| v2 discovery и pairing | src/engine/EnginePairing.ts |
| Loopback HTTP / WebSocket | src/engine/EngineWebSocketServer.ts |
| UI RPC / agent RPC | src/engine/EngineRpcConnection.ts, AgentRpcConnection.ts |
| MCP adapter | src/engine/mcp-cli.ts |
| Embedded browser/MCP commands | src/hosts/vscode/EngineBrowserAccess.ts |
| Legacy menu and settings status | src/hosts/vscode/VscodeWebviewProvider.ts, EngineSettingsStatus.ts |
| Browser transport | webview-ui/src/config/BrowserRpcTransport.ts |
| Diagnostics | src/engine/EngineDiagnostics.ts, EngineJournal.ts |

## Два контура доступа — не смешивать

- **HTTP v1:** legacy external access. Настройки запуска и экспорта HTTP v1 убраны из обычного меню Connections; сохранён условный блок отзыва прежнего доступа. Legacy backend и команды палитры сохранены. Для новых интеграций использовать MCP v2.
- **Engine v2:** локальный WebSocket /rpc, отдельный browser owner token и restricted agent token. В embedded команды skycode.engine.connect, skycode.engine.openBrowser, skycode.engine.stop. В standalone локальный CLI/Manager. MCP-адаптер работает через выбранное v2 pairing.
- v2 pairing: приватные записи external-access/v2/{workspace hash}.{host}.json; discovery предпочитает embedded, если запись существует. Недействительная запись не разрешает молчаливый обход. Живой handshake и проверка workspace/instance необходимы. Не экспортировать токены в журнал или чат.
- Локальные полномочия, ограничения и подтверждения остаются обязательными. Это не песочница. Встроенный режим требует доверенного локального workspace, без remote host.

Статус legacy API не доказывает подключение MCP к embedded. Публичный адаптер — [Skycode Bridge](../../../packages/skycode-bridge/README.md), отдельный npm-пакет 0.1.1. Не смешивать его с личным Codex Bridge.

## Браузер и восстановление

При первом открытии браузер получает локальный URL с fragment token. В новой сборке токен сохраняется в sessionStorage вкладки и origin, fragment удаляется. При разрыве доступны пять повторных попыток с backoff к тому же endpoint. Только явно перечисленные подписки восстанавливаются; изменяющие RPC не воспроизводятся. При неизвестном результате отправленной команды требуется сверка состояния, а не повтор вслепую.

После перезапуска instance/порт/токен могут измениться. Автоматическое безопасное обнаружение нового browser endpoint пока не реализовано. Открыть свежую локальную ссылку из Manager/Connections. Переподключение к прежнему endpoint не решает этот сценарий.

Сервер ограничивает inbound payload 16 MiB и закрывает сокет при обнаружении outbound bufferedAmount >32 MiB. Коды 1008 (slow client), 1011 (RPC), 1007 (invalid JSON), 1001 (shutdown). Диагностика новой сборки различает фиксированные категории закрытия; не пишет peer reason или сырые данные. Причина наблюдавшегося самопроизвольного разрыва **не доказана**.

## Состояние и визуализация

owner-client означает открытую браузерную сессию и защищает от остановки. Это не обязательно активная задача. Connections отдельно показывает доступность, реальную занятость и открытый браузер; при отсутствии ответа статус становится недоступным. Блокировки штатной остановки сохранены.

Требование: пользователь видит действия агента и актуальную задачу, независимо от инициатора; после восстановления — текущую картину, а не старый статус. Это критерий приёмки, не подтверждение полной реализации. Проверять фактический UI отдельно от RPC.

## Проверки

Регрессии BrowserRpcTransport (контролируемые сокеты), EngineSettingsStatus, EngineWebSocketServer (реальный Node-процесс и WebSocket, BrowserRpcTransport с DOM-фикстурой: восстановление snapshot при активной контролируемой задаче), EngineDiagnostics. EngineBrowserRecovery.test.ts — отдельная opt-in проверка реального Chromium и собранного React UI; запуск браузера в доступном окружении не завершился успешно, автоматизированная визуальная приёмка открыта. Ручное испытание повторных F5 при живой задаче Qwen пройдено владельцем (D-015). Manager исправлен отдельно: сохраняет собственный токен в sessionStorage, различает недоступный и остановленный Engine; пять реальных restart-циклов проверили свежий токен и отклонение прежнего (D-014). Новая сборка Manager пока не подтверждена. Сборка и автоматические тесты успешно пройдены на исходниках, но актуальный живой Engine/браузер необходимо проверять отдельно. Текущие результаты, точные открытые проблемы и следующий шаг — [CURRENT_WORK.md](../CURRENT_WORK.md).
