# AudioCPP Web Reader Assistant (модульная сборка)

## Структура проекта

- `src/00-meta.js` — заголовок UserScript (`==UserScript==`)
- `src/01-utils.js` — базовые утилиты (`clamp`, `hashStr`, `Emitter`, `Disposer`, `FSM`)
- `src/02-settings.js` — схема настроек, валидация, `loadSettings` / `saveSettings`
- `src/03-text-processor.js` — очистка, нормализация чисел/дат, словарь замен, разбивка на фрагменты
- `src/04-content-extractor.js` — извлечение сегментов из DOM, `ChunkMerger`, ID книги/главы
- `src/05-storage.js` — `IDBStore`, `CacheManager` (LRU), `ProgressStore`, `ProgressLocator`
- `src/06-audio-queue.js` — `AudioQueue`, транспорт `GM_xmlhttpRequest`, валидация Blob, `UrlManager`
- `src/07-page-helpers.js` — подсветка текста, `NavWatcher` (SPA), `SleepTimer`
- `src/08-test-exports.js` — экспорт модулей для юнит-тестов (`__AUDIOCPP_TEST__`)
- `src/09-icons.js` — SVG-иконки интерфейса
- `src/10-app.js` — ядро плеера (`App`)
- `src/11-ui.js` — интерфейс в Shadow DOM (`UI`)
- `src/12-main.js` — точка входа и безопасная инициализация
- `build.js` — скрипт сборки (без внешних зависимостей, только Node.js)

## Сборка

```bash
node build.js
```

Готовый юзерскрипт появится в `dist/audiocpp-reader.user.js`.
Для автоматической пересборки при редактировании:

```bash
node build.js --watch
```
