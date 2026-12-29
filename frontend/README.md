# Profkom Web frontend

[Документация проекта](../docs/README.md) · [Справка frontend](docs/README.md) ·
[Экраны и общие компоненты](../docs/architecture/interface.md) · [Сценарии участников](../docs/product/README.md)

Приложение на React 19 и TypeScript собирается через Vite. Веб-клиент обращается
к `/api` на том же домене. Перед запуском выберите, откуда экран получит данные.

## Environment

| Режим | Точка входа и источник данных |
| --- | --- |
| Демо в разработке | `index.html` в DEV. По умолчанию синтетический транспорт и выбор роли |
| Разработка с API | `index.html` в DEV с `VITE_DEMO_MODE=false`. Локальный прокси к одноразовому FastAPI |
| Рабочая страница после сборки | `index.html`. Запросы к серверу с сессионной cookie. Переключателя ролей нет |
| Учебная задача | Отдельный `training.html` в обеих сборках. [Тренажёр](docs/MOCKS.md#тренажёр) использует локальные примеры и запрещает сетевые запросы к API |

[Настройки Vite](vite.config.ts) ограничивают доступные браузеру переменные.
В `frontend/.env` допустимы только публичные настройки. Читайте каждую через
явное имя, не перебирайте `import.meta.env`. Значения попадают в клиент при
сборке. Адрес прокси Vite задаётся при запуске сервера.

| Переменная | Назначение |
| --- | --- |
| `VITE_ENVIRONMENT` | Обязательная метка `development`, `production` или `test`. Выбор демо зависит от `import.meta.env.DEV` и отдельного флага |
| `VITE_APP_ID`, `VITE_REDIRECT_URL` | [При старте](src/utils/env.ts) нужны обе строки. Для входа VK ID должны соответствовать приложению backend и зарегистрированному адресу перенаправления |
| `VITE_BACKEND_URL` | Цель прокси `/api` для dev и preview. По умолчанию `http://127.0.0.1:8000`. В браузер не передаётся |
| `VITE_DEMO_MODE`, `VITE_DEMO_ROLE` | Только в DEV. Строка `false` отключает демо. Роль по умолчанию `organizer` |
| `VITE_RELEASE_SHA` | Идентификатор сборки в диагностике обратной связи |
| `VITE_ACHIEVEMENT_PILOT` | `true` включает интерфейс [коллекции](../backend/docs/PROFILE_FEATURES.md). Серверный флаг независим. В демо вне тестов интерфейс включён |
| `VITE_WINTER_THEME` | `true` включает настройку зимнего оформления. В демо доступна по умолчанию |

## Commands

Из `frontend/` установите зависимости через `npm ci`. Для локальной проверки
без VK можно подставить синтетические настройки на время сеанса оболочки.
Выберите **один** вариант запуска.

```sh
export VITE_ENVIRONMENT=development VITE_APP_ID=0 VITE_REDIRECT_URL=http://127.0.0.1:5173

# Демо без backend
VITE_DEMO_MODE=true npm run dev -- --host 127.0.0.1 --port 5173 --strictPort

# С одноразовым API на выбранном локальном порту
VITE_DEMO_MODE=false VITE_BACKEND_URL=http://127.0.0.1:18080 npm run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

Для второго варианта запустите [временный API](../backend/TESTING.md#browser-verification)
с `--frontend-origin http://127.0.0.1:5173`. Рабочие данные и внешние сервисы
для таких проверок не нужны.

## Где менять экран

- Для списков используйте [общие запросы](src/utils/hooks/workspaceQueries.ts).
  Справочник участников и выбор кандидатов используют разные ключи кэша.
  Доступ к кандидатам вне состава проверяет сервер.
- Изменения ККР, истории и аватара проверяйте на [редакторе ККР](src/components/Workspace/UnifiedKkrEditor.tsx),
  [истории](src/components/Workspace/HistoryPanel.tsx) и [черновике аватара](src/components/Workspace/ProfileAvatarDraft.tsx).
  Файлы в `src/test/legacy` поддерживают тесты прежних контрактов. Импортировать их из приложения нельзя.

- [Маршруты](src/App.tsx) связывают URL и ленивые модули страниц.
  Сверьте [сборку ссылок](src/utils/routes.ts), [предзагрузку кода](src/utils/routePrefetch.ts)
  и пункт навигации. Сохраните прямой переход, возврат назад и фильтры.
- Для чтения и записи используйте [общий клиент](src/utils/api/index.ts),
  доменные `*.api.ts` и [типы API](src/utils/api/contract.ts).
  Текст ошибки выбирается [по коду](src/utils/api/messages.ts). При изменениях
  проверьте DTO, версию объекта и [обновление кеша TanStack Query](docs/READ_PATHS.md).
- Доступность действия определяет сервер для конкретного объекта.
  Для форм используйте существующие [ActionForm](src/components/Workspace/ActionForm.tsx),
  Formik и zod. Проверьте несохранённый ввод и конфликт версий.
  [Анкета регистрации](docs/README.md#регистрация) состоит из трёх шагов.
- Используйте CSS Modules, [токены](src/styles/vars.css) и общие компоненты.
  Проверьте обе темы, узкий экран, управление с клавиатуры, видимый фокус,
  загрузку, пустую выдачу, отказ в доступе и ошибку сети.

## Проверки

```sh
npm run lint
npm run format:check -- src/utils/routes.ts
npm run lint:readability -- src/utils/routes.ts
npm test -- --run
npm run build
```

В [проверках читаемости](../backend/TESTING.md#readability-checks) подставьте
свои файлы. `npm run build` выполняет `tsc -b` и создаёт `dist/`. Перед
проверкой рабочей сборки задайте настройки именно для неё.

Для [HTTP-интеграции](../backend/TESTING.md#http-integration) нужны адрес и
одноразовая метка `tests/live_api.py --integration-suite`. Для [Playwright](../backend/TESTING.md#browser-verification)
нужны готовая сборка, отдельный временный API и локальный Chromium. Проверки
меняют синтетические данные. Остановите временные процессы после проверки.

## Production

[Dockerfile](Dockerfile) собирает приложение. [nginx](nginx.conf) отдаёт
HTML с повторной проверкой кеша, для статики использует готовые `.gz` и
возвращает 404 для отсутствующего ресурса из `/assets/`. Сжатие JSON под
`/api/` исключает `/api/session`, `/api/auth/` и `/api/files/`.
[Чтение защищённого файла](../backend/docs/FILES.md) начинается с проверки
FastAPI, после которой nginx может отдать байты через внутренний `/_storage`.

Перед поставкой сверяйте фактические настройки сервера, сертификаты и
смонтированные каталоги по [регламенту выкладки](../DEPLOY.md).
