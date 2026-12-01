# Backend: действующие контракты

[Общая документация](../../docs/README.md) · [Архитектура и требования](../../docs/architecture/README.md)
· [Backend README](../README.md) · [Проверки](../TESTING.md)

| Область | Контракт |
| --- | --- |
| Публичная задача и приватное оценивание | [TRACKER_WORKFLOW](TRACKER_WORKFLOW.md) |
| Тип, приоритет, сроки, чеклист, связи, избранное | [TRACKER_STAGE2](TRACKER_STAGE2.md) |
| Вложения комментариев и доступ к байтам | [COMMENT_ATTACHMENTS](COMMENT_ATTACHMENTS.md) |
| Передача очереди при недоступном владельце | [QUEUE_OWNERSHIP](QUEUE_OWNERSHIP.md) |
| Удаление очереди и сохранность её истории | [QUEUE_DELETION](QUEUE_DELETION.md) |
| Аналитика, коэффициенты и сохранённые итоги | [SEASON_ANALYTICS](SEASON_ANALYTICS.md) |
| Профиль, достижения, шаблоны и внешние уведомления | [PROFILE_FEATURES](PROFILE_FEATURES.md) |
| Связь с ботом HereBot: очередь работы, отчёты, консоль | [BOT_API](BOT_API.md) |
| VK-беседа команды и уведомление о новой задаче | [TASK_CHAT_ANNOUNCEMENTS](TASK_CHAT_ANNOUNCEMENTS.md) |
| Сервисный аккаунт: вход по логину, права, невидимость, уведомления о входе | [SERVICE_ACCOUNT](SERVICE_ACCOUNT.md) |
| Браузерная сессия и VK ID | [BROWSER_SESSION_RELEASE](../../docs/operations/BROWSER_SESSION_RELEASE.md), [browser_sessions.py](../browser_sessions.py) |
| Импорт фото при входе через VK | [VK_AVATAR](VK_AVATAR.md) |
| История и скрытие текстов версий | [HISTORY](HISTORY.md) |
| Кто и когда одобрил или отклонил регистрацию | [REGISTRATION_DECISIONS](REGISTRATION_DECISIONS.md) |
| Обязательное отчество или явное подтверждение его отсутствия | [Поля регистрации](API_V13_ADDITIONS.md#заявки-регистрация-вход-и-кабинет-выпуск-1), [registration_fields.py](../registration_fields.py) |
| Создание блоков, два согласия и отложенное архивирование | [BLOCK_LIFECYCLE](BLOCK_LIFECYCLE.md) |
| Аватары блоков | [BLOCK_AVATARS](BLOCK_AVATARS.md) |
| Проекции чтения и производительность | [READ_PROJECTIONS](READ_PROJECTIONS.md) |
| Базовые уточнения API 1.3 и совместимость | [API_V13_ADDITIONS](API_V13_ADDITIONS.md); поздний тематический контракт имеет приоритет |
| Прежние гайды и их переход к материалам | [LEGACY_GUIDE_RETIREMENT](LEGACY_GUIDE_RETIREMENT.md) |
| HTML-вставки, preview, публикация и приватные изображения | [GUIDE_EMBEDS](GUIDE_EMBEDS.md) |
| Аудитория гайдов | [GUIDE_AUDIENCE](GUIDE_AUDIENCE.md) |
| Архивирование аккаунтов и retention | [ACCOUNT_RETENTION](ACCOUNT_RETENTION.md) |
| Репетиция миграции старой базы | [MIGRATION_V13](MIGRATION_V13.md) |

Сверяйте контракты с текущим OpenAPI и адресными тестами. Решения владельца
собраны в [указателе](../../docs/README.md), исторические аудиты —
в [архиве](../../docs/archive/README.md).
