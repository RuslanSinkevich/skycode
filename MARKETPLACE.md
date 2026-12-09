# Skycode AI

**Локальный AI-агент под ваши модели — VS Code, браузер и MCP.** Подключается к корпоративному OpenAI-совместимому шлюзу (vLLM, LiteLLM), к локальной модели (Ollama, LM Studio) или к облачным провайдерам — GigaChat, YandexGPT, OpenRouter и другим. Без аккаунтов, регистрации и подписок: код уходит только в ту модель, которую вы подключили.

*AI coding agent for VS Code that works with your own models — any OpenAI-compatible gateway, local or cloud. No accounts, no subscriptions.*

![Skycode](https://ruslansinkevich.ru/img/skycode.webp)

## Возможности

- **Агент с инструментами** — ищет по коду, читает файлы и отдельные методы, правит, запускает команды. Правки подсвечены в редакторе: добавленное зелёным, на месте удаления красная черта, при наведении видно, что было. Принять или отменить их можно панелью в чате или клавишами `Ctrl+Shift+Y` / `Ctrl+Shift+N`; откат идёт по сообщениям.
- **Рассчитан на модели попроще** — Qwen и аналоги с контекстом около 100 тысяч токенов. Skycode останавливает зацикленный ответ, бережёт контекст и подсказывает модели продолжить, если она объявила шаг и забыла его сделать.
- **Вкладки и очередь** — несколько задач параллельно, следующие сообщения ждут в очереди, пока агент работает.
- **Схемы и таблицы в чате** — схемы связей (Mermaid) и графики прямо в ответе; таблицу можно скопировать в Word или Excel.
- **Контекст под контролем** — кольцо показывает, сколько контекста занято и на что; длинную сессию можно сжать одной кнопкой.
- **Голосовой ввод** — для русского модель GigaAM: текст появляется в поле ввода во время речи, расставляет пунктуацию, работает офлайн. Движок и модель (около 250 МБ) скачиваются по кнопке во вкладке «Голос» в настройках.
- **Долговременная память** — агент сам запоминает важное о вас (для всех проектов) и о текущем проекте, только по вашим словам. Каждая запись видна в чате, её можно отменить; список и правка — во вкладке «Память».
- **MCP в обе стороны** — подключение внешних инструментов и делегирование задач Skycode из Claude, Codex и других локальных клиентов через [Skycode Bridge](https://www.npmjs.com/package/skycode-bridge).
- **Skycode Engine** — браузерный интерфейс к открытому VS Code, экспериментальное автономное ядро, локальное управление и диагностика.
- **Устойчивость** — автоматические повторы пустых ответов модели, независимые задачи и управление подтверждениями терминальных команд.

[Инструкция подключения и описание релиза 0.6.13](https://github.com/RuslanSinkevich/skycode).

## Быстрый старт

1. Откройте панель **Skycode** на боковой панели.
2. Шестерёнка → вкладка **Провайдер** → **OpenAI Compatible**.
3. Укажите адрес шлюза (например `https://llm.company.ru/v1`), ключ API и имя модели.
4. Задайте размер контекста модели и напишите задачу в чат.

Облачные провайдеры — в том же списке, в разделе «Ещё провайдеры».

## Ссылки

- Сайт: [ruslansinkevich.ru/skycode](https://ruslansinkevich.ru/skycode/)
- Исходный код: [github.com/RuslanSinkevich/skycode](https://github.com/RuslanSinkevich/skycode)
- Поддержать проект: [CloudTips](https://pay.cloudtips.ru/p/3a95e808), [Boosty](https://boosty.to/skycodeai)
- Статья на Хабре: [habr.com/ru/articles/1096732](https://habr.com/ru/articles/1096732/)
- Автор в Telegram: [t.me/ruslansinkevich](https://t.me/ruslansinkevich)

Лицензия Apache 2.0. В основе — открытые агенты Cline, Kilo Code и Continue (Apache 2.0).

## In English

Skycode AI is a coding agent for VS Code built for smaller models: Qwen and similar ones with a context of about 100k tokens, served through any OpenAI-compatible gateway. It searches and edits code, runs commands and highlights its edits in the editor so you can accept or reject them. It also has tabs with a message queue, long-term memory, charts and Mermaid diagrams in the chat, and offline voice input. The local Engine also supports a browser UI, experimental standalone operation and delegation from external MCP clients through Skycode Bridge. The interface is available in English and Russian; the docs are Russian first, and an English overview is in [README.en.md](https://github.com/RuslanSinkevich/skycode/blob/main/README.en.md).
