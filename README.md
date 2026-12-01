# Сайт профкома ВМК (profkom_web)

**[Документация и навигация](docs/README.md)** ·
[Архитектура и требования](docs/architecture/README.md) · [Руководства по сайту](docs/user-guides/README.md) ·
[Правила работы](AGENTS.md)

Текущие тематические контракты собраны в [backend/docs](backend/docs/README.md).
Датированные планы, решения и отчёты доступны через [указатель](docs/README.md).

Рабочее пространство профкома: аккаунты и заявки, блоки и составы, сезоны, мероприятия и подмероприятия, задачи и проверка результатов, отчёты, сводная и баллы, материалы и гайды, ПГАС. Версия API — 1.3.

| Папка | Что внутри |
| --- | --- |
| `backend/` | FastAPI, SQLAlchemy 2, SQLite. Описание — [backend/README.md](backend/README.md), проверки — [backend/TESTING.md](backend/TESTING.md) |
| `frontend/` | React 19, TypeScript, Vite. Описание — [frontend/README.md](frontend/README.md) |
| `docker-compose.yml` | Два контейнера: `backend` (uvicorn, база в `./data`) и `frontend` (nginx со сборкой, TLS и прокси `/api/`) |
| [DEPLOY.md](DEPLOY.md) | Поставка, сохранность данных, проверки и откат |
| [docs/architecture/](docs/architecture/README.md) | Действующие требования и архитектура. [Исходное задание v1.3](docs/archive/specifications/ARCHITECTURE_V13.md) |
| [AGENTS.md](AGENTS.md) | Правила работы с проектом |

## Локальный запуск

Если в рабочем дереве настроена локальная среда, см. `.local/README.md` и
`.local/bin/profkom`. В свежем клоне используйте Python 3.12 и Node 24
и установите зависимости в окружение проекта.

```sh
cd backend
python3.12 -m venv .venv && .venv/bin/pip install -r requirements.txt
cp .env.example .env        # DATABASE_PATH — отдельный файл для разработки
.venv/bin/uvicorn main:app --host 127.0.0.1 --port 8000
```

```sh
cd frontend
npm ci
cp .env.example .env        # VITE_DEMO_MODE=false — работать с локальным API, а не с демо-данными
npm run dev
```

Пустая база создаёт первого председателя из `ADMIN_NAME` и `ADMIN_PASSWORD` (пароль не короче 12 символов). В базе с аккаунтами председатель назначается только картой миграции по ID — см. [backend/docs/MIGRATION_V13.md](backend/docs/MIGRATION_V13.md).

## Проверки

```sh
cd backend && .venv/bin/python -m pytest          # весь backend
cd frontend && npm run lint && npm run build && npm test -- --run
```

Integration и браузерные проверки frontend идут только против одноразового API из `backend/tests/live_api.py` — порядок в [backend/TESTING.md](backend/TESTING.md). Настоящие VK и S3 в тестах не вызываются.

## Production

- В production используется серверная браузерная сессия с защищённой cookie.
  Для входа через VK нужны согласованные `VK_CLIENT_ID` и `VITE_APP_ID`,
  зарегистрированный адрес возврата и фактический origin сайта. См.
  [настройку браузерного входа](docs/operations/BROWSER_SESSION_RELEASE.md).
- Файлы отдаются через `GET /api/files/{id}/content`: backend проверяет права, nginx забирает байты из хранилища по внутреннему `/_storage`. Ссылки на хранилище до браузера не доходят.
- Порт backend открыт только на 127.0.0.1, снаружи сайт доступен через nginx.
