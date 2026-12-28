# Backend: действующие контракты

[Общая документация](../../docs/README.md) · [Архитектура и требования](../../docs/architecture/README.md)
· [Backend README](../README.md) · [Проверки](../TESTING.md)

| Область | Контракт |
| --- | --- |
| Сессия, OpenAPI, коды отказов и конфликты версий | [HTTP](../../docs/architecture/http.md) |
| Период сезона, закрытие мероприятия, команды, созвоны и отчёты | [EVENTS](EVENTS.md) |
| Загрузка, привязка файлов, выдача и очистка | [FILES](FILES.md) |
| Публичная задача и приватное оценивание | [TRACKER_WORKFLOW](TRACKER_WORKFLOW.md) |
| Тип, приоритет, сроки, чеклист, связи, избранное | [TRACKER_STAGE2](TRACKER_STAGE2.md) |
| Вложения комментариев и доступ к байтам | [COMMENT_ATTACHMENTS](COMMENT_ATTACHMENTS.md) |
| Передача очереди при недоступном владельце | [QUEUE_OWNERSHIP](QUEUE_OWNERSHIP.md) |
| Удаление очереди и сохранность её истории | [QUEUE_DELETION](QUEUE_DELETION.md) |
| Пакетное оценивание, шаблоны, контроль и версии сводной | [KKR_ACCOUNTING](KKR_ACCOUNTING.md) |
| Сбор, согласование, подписание и архив ПГАС | [PGAS_PILOT](PGAS_PILOT.md) |
| Изоляция обращений и очереди поддержки | [Настройки и права](../../docs/architecture/tracker.md#обращения-и-предложения-ачивок) |
| Аналитика, коэффициенты и сохранённые итоги | [SEASON_ANALYTICS](SEASON_ANALYTICS.md) |
| Профиль, достижения, шаблоны и внешние уведомления | [PROFILE_FEATURES](PROFILE_FEATURES.md) |
| Связь с ботом HereBot: очередь работы, отчёты, консоль | [BOT_API](BOT_API.md) |
| VK-беседа команды и уведомление о новой задаче | [TASK_CHAT_ANNOUNCEMENTS](TASK_CHAT_ANNOUNCEMENTS.md) |
| Сервисный аккаунт: вход по логину, права, невидимость, уведомления о входе | [SERVICE_ACCOUNT](SERVICE_ACCOUNT.md) |
| Браузерная сессия и VK ID | [BROWSER_SESSION_RELEASE](../../docs/operations/BROWSER_SESSION_RELEASE.md), [browser_sessions.py](../browser_sessions.py) |
| Импорт фото при входе через VK | [VK_AVATAR](VK_AVATAR.md) |
| История и скрытие текстов версий | [HISTORY](HISTORY.md) |
| Поля анкеты, подача и история решений о регистрации | [REGISTRATION_DECISIONS](REGISTRATION_DECISIONS.md) |
| Создание блоков, два согласия и отложенное архивирование | [BLOCK_LIFECYCLE](BLOCK_LIFECYCLE.md) |
| Аватары блоков | [BLOCK_AVATARS](BLOCK_AVATARS.md) |
| Проекции чтения и производительность | [READ_PROJECTIONS](READ_PROJECTIONS.md) |
| Доступ к материалам, черновик, публикация и корзина | [MATERIALS](MATERIALS.md) |
| Прежние гайды и их переход к материалам | [LEGACY_GUIDE_RETIREMENT](LEGACY_GUIDE_RETIREMENT.md) |
| HTML-вставки, preview, публикация и приватные изображения | [GUIDE_EMBEDS](GUIDE_EMBEDS.md) |
| Аудитория гайдов | [GUIDE_AUDIENCE](GUIDE_AUDIENCE.md) |
| Архивирование аккаунтов и retention | [ACCOUNT_RETENTION](ACCOUNT_RETENTION.md) |
| Репетиция миграции старой базы | [MIGRATION_V13](MIGRATION_V13.md) |

Сверяйте правила с обработчиком и адресными тестами. В OpenAPI для части
ответов не описаны поля. Примеры есть в [разборе HTTP](../../docs/architecture/http.md).
Для прежних ссылок сохранён [указатель разделов API 1.3](API_V13_ADDITIONS.md).
Исторические аудиты находятся в [архиве](../../docs/archive/README.md).
