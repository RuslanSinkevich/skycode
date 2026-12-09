# Карта актуальности документации

Срез 2026-12-08. Инвентаризация обнаружила 45 существовавших Markdown-файла в docs. Это реестр, а не утверждение, что все документы прошли построчную техническую проверку.

## Источники истины

| Вопрос | Основной источник |
|---|---|
| Стратегия, роли, правила инженерных решений | ENGINEERING_POLICY.md |
| Что делать сейчас и когда этап завершён | CURRENT_WORK.md |
| Почему приняли решение и чем проверили | DECISION_LOG.md |
| Что действительно реализовано | Исходники, результаты тестов, фактический runtime |
| Два хоста и транспорт | architecture/ENGINE_RUNTIME.md |
| Публичное описание выпущенной версии | README, MARKETPLACE, CHANGELOG, соответствующий release |

При расхождении старого документа с текущим планом по стратегии руководствоваться политикой и планом. При расхождении документа с кодом по реализации фиксировать дефект документа/кода. Не объявлять план реализованным.

## Статус групп

| Документы | Состояние и границы |
|---|---|
| docs/README.md, internals/README.md, ENGINEERING_POLICY.md, CURRENT_WORK.md, DECISION_LOG.md, DOCUMENTATION_STATUS.md | Вход и новые правила работы; проверять при каждом возобновлении |
| internals/architecture/ENGINE_RUNTIME.md | Новый технический обзор, опирается на прочитанные EnginePairing, EngineBrowserAccess, EngineManager, EngineWebSocketServer, BrowserRpcTransport, обработчики настроек |
| architecture/overview.md и en/architecture/overview.md, internals/architecture/OVERVIEW.md | Внесена граница VS Code-only обзора и ссылка на Engine. Старые диаграммы сохранены; весь остальной текст не перепроверен |
| internals/ROADMAP.md | Исторический срез октября; действующий план вынесен |
| internals/agent-rules/general.md, internals/development/GENERAL.md | Вход в политику/план/журнал; старые технические рецепты требуют проверки по коду |
| internals/architecture/PROMPTS.md, CONTEXT_MANAGEMENT.md | Добавлены подтверждённые уточнения о протоколе и границах испытаний. Остальная архитектура требует сверки |
| internals/architecture/CHAT_PIPELINE_ARCHITECTURE.md, internals/plans/context-trim.md | Проектные материалы; не считать доказательством реализации |
| architecture/core.md, architecture/context-management.md, en/architecture/core.md, en/architecture/context-management.md, internals/architecture/CORE.md | Существующие технические руководства; перепроверить при изменении Core/context. Изучены отдельные сведения о контексте, полного аудита нет |
| development/adding-settings.md, adding-tools.md, getting-started.md, network.md, settings-ux.md; en/development/adding-settings.md, adding-tools.md, getting-started.md, network.md | Существующие руководства; обновлять связанные RU/EN пары при изменении соответствующей подсистемы. Полная сверка ещё не проводилась |
| internals/ADDING_SETTINGS.md, BUILD.md, development/NETWORK.md, development/TOOLS.md, agent-rules/network.md, agent-rules/protobuf.md | Существующие внутренние рецепты; сверить с текущим package.json и исходниками перед использованием. Сборка актуальной ветки подтверждена отдельно |
| systems/diff-system.md, indexing-system.md, mcp.md, voice-input.md; en/systems/diff-system.md, indexing-system.md, mcp.md, voice-input.md | Существующие руководства подсистем; полная проверка содержимого не проводилась |
| internals/CODE_SEARCH.md, DIFF_SYSTEM.md, INDEXING_SYSTEM.md, TERMINAL_SYSTEM.md, VOICE_INPUT.md, mcp/how-mcp-works.md | Существующие материалы; проверять непосредственно при соответствующем этапе |

Корневые README.md, README.en.md и CONTRIBUTING.md содержат входные ссылки; README на обоих языках уточняет различие legacy HTTP и Engine v2. Публичный релиз, Marketplace и CHANGELOG не меняются под незавершённую работу.

## Как поддерживать

- Новая архитектурная развилка: решение и доказательства в журнале; актуальная схема в соответствующем документе.
- Исправление/проверка: запись о результате в журнале, новый статус в CURRENT_WORK.md.
- Изменение пользовательского поведения: обновить связанные руководства RU/EN, не обещать неподтверждённое.
- Историческое описание не удалять из-за временного конфликта; обозначить границы актуальности, затем сверить и исправить.
- На приёмке этапа проверить именно относящиеся документы и ссылки; не читать десятки файлов при каждом простом запросе.

Ограничение этого этапа: полный построчный аудит всех 45 прежних файлов не выполнялся. Изменена структура документации и подтверждённые сведения, относящиеся к текущей работе. Новые документы не загружаются автоматически во все будущие чаты; обязательный вход задаётся ссылками и процессом восстановления.
