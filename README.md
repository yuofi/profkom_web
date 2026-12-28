# Сайт Профкома ВМК (profkom_web)

**[Документация и навигация](docs/README.md)** ·
[Предметная область](docs/product/README.md) · [Архитектура](docs/architecture/README.md) ·
[Руководства по сайту](docs/user-guides/README.md) · [Правила работы](AGENTS.md)

Рабочее пространство Профкома ВМК объединяет регистрации и заявки, блоки,
мероприятия, сезоны, трекер, отчёты, ККР, материалы, гайды и ПГАС.
Основной API находится под `/api`. У HereBot свой [контракт](backend/docs/BOT_API.md)
под `/api/bot/v1`.

| Часть проекта | Где начать |
| --- | --- |
| FastAPI, SQLAlchemy 2 и SQLite | [Backend](backend/README.md) · [Контракты](backend/docs/README.md) |
| React 19, TypeScript и Vite | [Frontend](frontend/README.md) · [Документация клиента](frontend/docs/README.md) |
| Права и операции с объектами | [Роли и доступ](docs/product/access.md) · [HTTP и ревизии](docs/architecture/http.md) |
| Проверки и поставка | [Тестирование](backend/TESTING.md) · [Выкладка и откат](DEPLOY.md) |
| Прежние задания и отчёты | [Архив](docs/archive/README.md) · [Исходное задание v1.3](docs/archive/specifications/ARCHITECTURE_V13.md) |

## Локальный запуск

Для чистого клона нужны Python 3.12 и Node 24. Команды ниже выполняются
из корня проекта. Сначала установите зависимости.

```sh
(cd backend && python3.12 -m venv .venv && .venv/bin/python -m pip install -r requirements.txt)
(cd frontend && npm ci)
```

**Посмотреть интерфейс на демонстрационных данных** можно без сервера API.

```sh
(cd frontend && VITE_ENVIRONMENT=development VITE_APP_ID=0 VITE_REDIRECT_URL=http://127.0.0.1:5173 VITE_DEMO_MODE=true npm run dev -- --host 127.0.0.1 --port 5173 --strictPort)
```

**Проверить клиент с обработчиками API** можно на одноразовой SQLite.
Запустите две команды в разных терминалах из корня проекта. Выберите
свободные порты и используйте один и тот же адрес браузера в обеих командах.
Для входа по паролю используйте данные синтетической учётной записи из
[тестового сервера](backend/tests/live_api.py). Внешние провайдеры не нужны.

```sh
(cd backend && BROWSER_AUTH_ORIGIN=http://127.0.0.1:5173 .venv/bin/python tests/live_api.py --port 18080 --frontend-origin http://127.0.0.1:5173)
```

```sh
(cd frontend && VITE_ENVIRONMENT=development VITE_APP_ID=0 VITE_REDIRECT_URL=http://127.0.0.1:5173 VITE_BACKEND_URL=http://127.0.0.1:18080 VITE_DEMO_MODE=false npm run dev -- --host 127.0.0.1 --port 5173 --strictPort)
```

После проверки остановите оба процесса. Для отдельной установки с постоянной
базой см. [подготовку backend](backend/README.md#запись-и-сохранность).
В контейнере начального председателя создаёт скрипт перед запуском API.
В базе с существующими аккаунтами предусмотрена [миграция по ID](backend/docs/MIGRATION_V13.md).

## Проверки

Для воспроизводимого запуска из корня используйте [общий CLI](tools/README.md).
Команда `python3 tools/profkom.py doctor` проверяет доступность инструментов.
Для ссылок и инструкций достаточно `python3 tools/profkom.py check docs`.

```sh
(cd backend && .venv/bin/python -m pytest tests -q)
(cd frontend && npm run lint && npm run build && npm test -- --run)
```

[HTTP-интеграция](backend/TESTING.md#http-integration) и
[браузерные проверки](backend/TESTING.md#browser-verification) запускаются отдельно.
Для каждого набора нужен свой временный сервер с синтетическими данными.
Локальные помощники из `.local/` не требуются для запуска из чистого клона.

## Production

[Compose](docker-compose.yml) определяет backend с томом `./data` и frontend
с nginx, TLS и прокси `/api/`. Порт backend привязан к loopback.
Для браузерного входа используются серверные сессии. Перед изменением входа
сверьте [протокол, origin и настройки VK ID](docs/operations/BROWSER_SESSION_RELEASE.md).
Для [выдачи файлов](backend/docs/FILES.md) backend проверяет права, а nginx
получает байты через внутренний `/_storage`. Действующая конфигурация
конкретного стенда проверяется по [регламенту поставки](DEPLOY.md).
