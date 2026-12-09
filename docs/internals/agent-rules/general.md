# Общие правила для AI агента

Этот файл содержит важные знания о кодовой базе — неочевидные паттерны, которые экономят время.

**До любой существенной работы** восстановить контекст: [инженерная политика](../ENGINEERING_POLICY.md), [текущий план](../CURRENT_WORK.md), последние относящиеся к задаче записи [журнала](../DECISION_LOG.md). Не менять приоритеты автоматически по последней реплике. После значимого действия обновить план и журнал, зафиксировать проверки и ограничения. Старые рекомендации по конкретным API ниже сверять с кодом.

## Когда добавлять сюда

- Пользователю пришлось вмешаться и исправить
- Понадобилось много итераций чтобы что-то заработало
- Что-то работает не так как ожидалось
- Изменение затронуло файлы, которые не очевидны

## Важные моменты

### Сборка

- Это VS Code расширение (`skycode.skycode-ai`) — проверяй `package.json` для скриптов
- `npm run compile` — типы + линт + сборка
- `node esbuild.mjs` — быстрая сборка
- `npm run test:unit` — юнит-тесты (mocha)

### gRPC/Protobuf

Proto файлы в `proto/skycode/*.proto`:
- После изменений: `npm run protos`
- Генерация в: `src/shared/proto/`, `src/generated/`, `webview-ui/src/services/grpc-client.ts` (в git не хранится)
- Номера полей не менять; удалённые — `reserved N;`
- `scripts/generate-state-proto.mjs` не запускать
- Новые enum значения требуют обновления конверсий в `src/shared/proto-conversions/`

### Добавление API провайдера

**Три обязательных места** (иначе сбросится на Anthropic):
1. `proto/skycode/models.proto` — enum `ApiProvider`
2. `convertApiProviderToProto()` в `api-configuration-conversion.ts`
3. `convertProtoToApiProvider()` там же

### Инструменты в промпте

**Всегда смотри похожие инструменты!**

Полная цепочка:
1. `SkycodeDefaultTool` enum
2. Файл в `tools/`
3. Регистрация в `init.ts`
4. Добавление в `variants/*/config.ts`
5. Хэндлер
6. `ToolExecutor.ts`

### GlobalState

При добавлении ключа:
1. Поле в `GLOBAL_STATE_FIELDS` в `state-keys.ts` (тип `GlobalState` выводится автоматически)
2. Чтение через `stateManager.getGlobalStateKey("myKey")`
3. Запись через `stateManager.setGlobalState("myKey", value)`

**Частая ошибка**: Добавить в `state-helpers.ts` return без добавления в `GLOBAL_STATE_FIELDS` — типы не совпадут.

### Состояние при отмене

Статус не обновляется при отмене задачи. Проверять:
```typescript
const wasCancelled = status === "generating" && (!isLast || lastMessage?.ask === "resume_task")
```

### Сетевые запросы

**НЕ использовать** глобальный `fetch` или дефолтный `axios`!

```typescript
import { fetch } from '@/shared/net'
import { getAxiosSettings } from '@/shared/net'
```

## Responses API (OpenAI Codex, OpenAI Native)

Требуют native tool calling. XML не работает.

Проверить:
1. Провайдер в `isNextGenModelProvider()` в `model-utils.ts`
2. Модель имеет `apiFormat: ApiFormat.OPENAI_RESPONSES`

