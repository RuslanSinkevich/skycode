# Skycode AI

AI-агент для VS Code. Расширение `skycode.skycode-ai` в Visual Studio Marketplace, работает в обычном VS Code 1.90+. Страница для пользователей — [MARKETPLACE.md](../../MARKETPLACE.md), история версий — [CHANGELOG.md](../../CHANGELOG.md). Сайт: https://ruslansinkevich.ru/skycode/ . Исходный код: https://github.com/RuslanSinkevich/skycode .

Это индекс документации разработчика. Прежний форк VS Code (Skycode.exe, установщики) больше не выпускается.

## Обязательный вход для совместной разработки

Перед продолжением работы, сменой архитектуры или восстановлением контекста прочитать в этом порядке:

1. [ENGINEERING_POLICY.md](./ENGINEERING_POLICY.md) — роль технического лидера, инженерные принципы, правила решений и передачи контекста.
2. [CURRENT_WORK.md](./CURRENT_WORK.md) — действующий этап, критерии приёмки, блокеры, следующий шаг.
3. [DECISION_LOG.md](./DECISION_LOG.md) — история значимых действий и доказательств; прочитать относящиеся к задаче записи.
4. Сверить фактический Git/Engine status. Выбирать только нужные технические материалы.

[DOCUMENTATION_STATUS.md](./DOCUMENTATION_STATUS.md) — карта актуальности, границы проверенности документации. [ENGINE_RUNTIME.md](./architecture/ENGINE_RUNTIME.md) — два хоста, транспорт, авторизация и ограничения текущей реализации.

Эти документы задают процесс разработки, но не заменяют код, тесты и явные разрешения владельца.

## Быстрый старт

Из корня репозитория:

```bash
npm ci
cd webview-ui && npm ci && cd ..
npm run protos      # после клонирования и после любых правок .proto
npm run package     # типы + webview + линт + бандл
npm run test:unit   # юнит-тесты (mocha)
```

Попробовать: `npm run package:vsix`, поставить `dist/skycode.vsix` в VS Code, затем `Developer: Reload Window`. Проверки, упаковка и релиз (тег `ext-vX.Y.Z`, workflow `.github/workflows/skycode-extension.yml`) — в [docs/BUILD.md](./BUILD.md). При релизе нужно поднять `version` в `package.json` и дописать запись в [CHANGELOG.md](../../CHANGELOG.md).

## Документация

Общий индекс: [docs/README.md](../README.md).

- [docs/BUILD.md](./BUILD.md) — сборка, проверки, релиз
- [docs/ADDING_SETTINGS.md](./ADDING_SETTINGS.md) — добавление настроек

### Архитектура
- [docs/architecture/OVERVIEW.md](./architecture/OVERVIEW.md) — общий обзор
- [docs/architecture/CORE.md](./architecture/CORE.md) — core модуль
- [docs/architecture/PROMPTS.md](./architecture/PROMPTS.md) — система промптов
- [docs/architecture/CHAT_PIPELINE_ARCHITECTURE.md](./architecture/CHAT_PIPELINE_ARCHITECTURE.md) — пайплайн чата
- [docs/architecture/CONTEXT_MANAGEMENT.md](./architecture/CONTEXT_MANAGEMENT.md) — управление контекстом

### Подсистемы
- [docs/DIFF_SYSTEM.md](./DIFF_SYSTEM.md) — система diff: подсветка в редакторе, панель изменений, откат
- [docs/VOICE_INPUT.md](./VOICE_INPUT.md) — голосовой ввод GigaAM (sherpa-onnx)
- [docs/CODE_SEARCH.md](./CODE_SEARCH.md) — поиск по коду (карта репозитория)
- [docs/INDEXING_SYSTEM.md](./INDEXING_SYSTEM.md) — векторный индекс (необязательно)
- [docs/TERMINAL_SYSTEM.md](./TERMINAL_SYSTEM.md) — терминал и фоновые команды
- [docs/mcp/how-mcp-works.md](./mcp/how-mcp-works.md) — как работает MCP

### Разработка
- [docs/development/GENERAL.md](./development/GENERAL.md) — общие правила
- [docs/development/TOOLS.md](./development/TOOLS.md) — добавление инструментов
- [docs/development/NETWORK.md](./development/NETWORK.md) — сетевые запросы
- [docs/agent-rules/](./agent-rules/) — правила для AI агента

### Дорожная карта
- [ROADMAP.md](./ROADMAP.md) — историческая дорожная карта и переход к текущему плану
