# Satisfactory Control Room

Локальный пульт администрирования выделенного сервера Satisfactory: состояние контейнера и хоста через SSH, встроенный HTTP API игры, обновление сервера, лимит игроков, а также разбор и правка файлов сохранений `.sav` вместе с картой построек и энергосетью. Приложение однопользовательское, работает на рабочей машине; вовне не уходит ничего, кроме запросов к тем адресам, которые вы сами ввели в окне настроек.

## Запуск

```
npm install        # зависимости из package.json
npm run dev        # vite + electron в режиме разработки
npm test           # юнит-тесты разбора сохранений и SSH-слоя (без живого сервера)
npm run build      # сборка renderer-бандла в dist/
npm run dist       # сборка + портативный EXE в release/
```

Пиксельные проверки интерфейса (карта, выбор объекта, колесо мыши, подложка рельефа) запускаются отдельными флагами: `npx electron tests/desktop-smoke.mjs --map-pan`, `--map-wheel`, `--map-selection`, `--map-fixture`, `--map-input`, `--map-basemap`, `--map-atlas <файл .pmtiles>` (последний требует скачанный архив FICSIT Atlas). Проверка собранного пакета: `npx electron tests/packaged-save-smoke.mjs <resources>`.

Каталог сборки staging-файлов в дереве проекта на этой машине блокируется процессом редактора, поэтому портативную сборку направляют во временную папку и готовый EXE копируют в `release/` без перезаписи:

```
npx electron-builder --win portable --config.directories.output=<временный каталог вне дерева проекта>
```

Игровой сервер во время разработки не останавливается и не обновляется: эти операции реализованы, но запускаются только по явному запросу.

## Опрос сервера

Два независимых канала, оба описаны в [lib/server.mjs](lib/server.mjs):

- **SSH** — `docker inspect`, `docker stats --no-stream`, `free -b`, `df -B1 /`, `uptime` и три команды обновления (`docker stop`, `docker compose pull`, `docker compose up -d`). Подключение по паролю с обязательной сверкой отпечатка хоста (`hostVerifier`, SHA-256), команды выполняются через `sudo -n`, то есть без интерактивного ввода пароля.
- **HTTP API выделенного сервера** — `POST https://<хост>:7777/api/v1` с телом `{ function, data }` и Bearer-токеном, полученным в `PasswordLogin`; далее `QueryServerState`, `EnumerateSessions`, `DownloadSaveGame`. Это собственный API игры, библиотекой он не подключается — запросы собраны на встроенном модуле `node:https`.

Ссылки на описания серверной части — это документация, а не зависимости; доступность обеих проверена:

- [Dedicated Server API — Ficsit Remote Monitoring](https://docs.ficsit.app/ficsitremotemonitoring/latest/dedicatedserver.html) — описание встроенного HTTP API выделенного сервера.
- [Dedicated servers — Satisfactory Wiki](https://satisfactory.wiki.gg/wiki/Dedicated_servers) — параметры запуска, порты, права доступа.

Логины и пароли не хранятся в репозитории: профиль сервера лежит в `server-profile.json` (в `.gitignore`), в собранном приложении — в `connection.bin` внутри профиля пользователя, зашифрованном через `safeStorage` Electron. Портативный EXE с версии 1.0.4 больше не содержит `server-profile.json` в `resources`.

## Разбор файлов сохранения

- **[@etothepii/satisfactory-file-parser](https://github.com/etothepii4/satisfactory-file-parser)** — чтение и запись `.sav`, типы свойств билдов, `BuildableSubsystemSpecialProperties` и `PowerLineSpecialProperties`, из которых собирается энергосеть. Версия 4.1.2 подключена не из реестра, а как вендорный архив `vendor/satisfactory-file-parser-4.1.2.tgz` (`"file:vendor/..."` в зависимостях), чтобы сборка не зависела от недоступности npm и чтобы используемая версия парсера была зафиксирована.
- **pako 2.2.0** — транзитивная зависимость парсера (ZLIB-сжатие блоков сохранения).
- Свой слой поверх парсера: [lib/save.mjs](lib/save.mjs) (документ, поиск, правки, отчёт по энергии), [lib/save-worker.mjs](lib/save-worker.mjs) (обработка в рабочем потоке), [lib/save-client.mjs](lib/save-client.mjs) (фасад для основного процесса).

Пример сохранения в `saved-games-origin/` — ваш собственный файл, в репозиторий не попадает (`*.sav` и `/saved-games-origin/` в `.gitignore`).

## Подложка рельефа

Схему построек можно положить на рельеф из [FICSIT Atlas](https://ficsit-atlas.com). Приложение не скачивает и не поставляет изображения: в редакторе карты кнопка «Подложить рельеф FICSIT Atlas» открывает архив `.pmtiles`, который вы скачали сами, а путь к нему запоминается между запусками.

- Формат читается по спецификации [PMTiles v3](https://github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md): читатель — [lib/pmtiles.mjs](lib/pmtiles.mjs), привязка тайловой сетки к игровым координатам — [lib/atlas.mjs](lib/atlas.mjs). Архив без описания сетки отклоняется: никаких догадок о происхождении тайлов, только блок `grid` из самого файла.
- В сегодняшнем архиве один уровень — z7, 16 см/пиксель, 128×128 тайлов. Широкий вид берётся из обзорного холста мировых координат (2048×2048), который слой собирает в фоне из всех тайлов архива: панорама и зум меняют только окно выборки и не перекачивают архив. Пока обзор собирается, широкий вид подстилается укрупнёнными тайлами, чтобы кадр не был пустым, а строка «Рельеф N%» под картой показывает готовность. За границами архива слой обрезается по `border` из метаданных: источник рисует там пустоту чёрным. При приближении, когда тайлов в кадре не больше 144, они рисуются в настоящем размере и детальность возвращается.
- Подложка затемнена и включается кнопкой «Подложка FICSIT Atlas» на панели инструментов карты — постройки и линии энергосети всегда рисуются поверх неё.
- FICSIT Atlas просит указывать авторство, поэтому под картой стоит строка «Map rendered by FICSIT Atlas (https://ficsit-atlas.com)», открывающая сайт. Это просьба, а не лицензия: сами изображения не лицензированы, а всё изображённое на них принадлежит Coffee Stain Studios. Именно поэтому подложка не входит в сборку и подключается вручную.
- В тестах подложка проверяется синтетическим архивом из [tests/pmtiles-fixture.mjs](tests/pmtiles-fixture.mjs): флаг `--map-basemap` сверяет цвет каждого тайла с его проекцией в игровых сантиметрах, а `npm test` покрывает читателя, обратное преобразование Гильберта и план загрузки. Флаг `--map-atlas <файл .pmtiles>` прогоняет слой на настоящем архиве FICSIT Atlas, скачанном вручную: дожидается готовности обзорного холста по строке прогресса, проверяет декодирование AVIF, покрытие видимой части границ архива, отсутствие рельефа за границами и при выключенном слое, плавность зума. Сам архив в репозиторий не входит.

## Зависимости и лицензии

Сведения проверены по трём источникам: поле `license` и текст лицензии в установленном пакете, метаданные вендорного архива и данные GitHub API. Дата проверки — 2026-12-17.

| Пакет | Версия | Роль | Лицензия | Репозиторий |
|---|---|---|---|---|
| `@etothepii/satisfactory-file-parser` | 4.1.2 | разбор и запись `.sav` | MIT, © 2021–2025 etothepii (текст `LICENCE.md` внутри пакета) | [etothepii4/satisfactory-file-parser](https://github.com/etothepii4/satisfactory-file-parser) |
| `pako` | 2.2.0 | ZLIB для сжатых блоков | MIT AND Zlib | [nodeca/pako](https://github.com/nodeca/pako) |
| `ssh2` | 1.17.0 | SSH-клиент для опроса хоста | MIT, © Brian White | [mscdex/ssh2](https://github.com/mscdex/ssh2) |
| `react`, `react-dom` | 19.3.1 | интерфейс | MIT, © Meta Platforms | [react/react](https://github.com/react/react) |
| `lucide-react` | 0.468.0 | иконки | ISC; часть прав на производные от Feather (MIT) принадлежит Cole Bemis, 2013–2022 | [lucide-icons/lucide](https://github.com/lucide-icons/lucide) |
| `electron` | 45.7.0 в собранном EXE, 39.8.10 установлен локально | оболочка приложения и рантайм тестов | MIT, © Electron contributors, © 2013–2020 GitHub | [electron/electron](https://github.com/electron/electron) |
| `electron-builder` | 26.18.0 | сборка портативного EXE | MIT, © 2015 Loopline Systems | [electron-userland/electron-builder](https://github.com/electron-userland/electron-builder) |
| `vite` | 6.4.6 | сборка renderer | MIT | [vitejs/vite](https://github.com/vitejs/vite) |
| `@vitejs/plugin-react` | 4.7.0 | JSX/Fast Refresh | MIT | [vitejs/vite-plugin-react](https://github.com/vitejs/vite-plugin-react) |
| `concurrently` | 9.2.5 | запуск web + electron в dev | MIT, © 2015 Kimmo Brunfeldt | [open-cli-tools/concurrently](https://github.com/open-cli-tools/concurrently) |
| `wait-on` | 8.0.5 | ожидание dev-сервера в `npm run dev` | MIT, © 2015 Jeff Barczewski | [jeffbski/wait-on](https://github.com/jeffbski/wait-on) |

Замечания, которые стоит держать в голове:

- Все перечисленные лицензии — разрешительные (MIT / ISC / Zlib). Они позволяют и использовать, и модифицировать код, и распространять собранное приложение, в том числе приватно; взамен требуется сохранить текст лицензии и уведомление об авторских правах в распределении. Локально этого никто не нарушает: в собранном пакете рядом с EXE лежат `LICENSE.electron.txt` и `LICENSES.chromium.html`. При публичной раздаче стоит добавить `THIRD-PARTY-NOTICES` с перечислением пакетов из таблицы выше.
- У `lucide-icons/lucide` поле лицензии в GitHub API отдано как `NOASSERTION`: репозиторий содержит составной лицензионный текст (ISC плюс производные от Feather). Сам пакет `lucide-react` лицензирован явно — ISC с указанием Feather/MIT-прав; этого достаточно для нашего использования.
- Расхождение по Electron: в `package.json` заявлен `^45.7.0`, в `node_modules` установлен 39.8.10 — рантайм Electron на этой машине заблокирован процессом редактора и не переустанавливается на месте, поэтому тесты идут на 39.8.10 (это значение попадает в логи тестов), а `build.electronVersion` (45.7.0) задаёт версию внутри собранного EXE.
- Отдельного лицензирования требует не код, а игровые материалы: карта игры, её изображения и 3D-модели, да и сам билд выделенного сервера в контейнере — всё это принадлежит Coffee Stain Studios. В бандл приложения ничего игрового не встроено: в `src` нет изображений и шрифтов, `index.html` не подгружает внешние ресурсы, шрифты берутся системные. Загруженные для изучения модели карты лежат в `artefacts/map` (в `.gitignore`), это сторонняя пользовательская модель с MakerWorld, её условия использования не проверялись и в релиз она не входит. Рельеф для подложки берётся только из FICSIT Atlas (см. раздел «Подложка рельефа»); интерактивная карта satisfactory-calculator и SCIM не используются — первый прямо запрещает повторное использование своих данных, второй не публикует ни лицензию, ни автора и перерабатывает тот же SCIM.
