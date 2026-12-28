import { normalizeApiError, type ApiError } from "./request";
import type { SeasonBlocker } from "./contract";
import { displayDate } from "../dates";

/**
 * Russian texts of API errors, chosen by the stable `code` and then by status (FIX_PLAN
 * 2.13, A-FE-3). The server's English `message` is only a technical detail and never the
 * text itself. The owner approves these texts (decision 42).
 */
export const ERROR_TEXTS: Record<string, string> = {
  session_changed: "Сессия изменилась. Обновите данные перед повторным действием.",
  csrf_rejected: "Сервер не смог подтвердить источник запроса.",
  invalid_block_name:
    "Название блока должно содержать от 1 до 120 символов, без запятых, слешей и управляющих символов.",
  event_kkr_snapshot_missing: "Утверждённая сводка за этот сезон недоступна.",
  block_kkr_snapshot_missing: "Утверждённая сводка за этот сезон недоступна.",
  block_archived: "Блок удалён. Прежние задачи и ККР сохранены, новые задачи создавать нельзя.",
  block_deletion_human_required:
    "Удаление должны подтвердить два разных действующих руководителя. Сервисный аккаунт не участвует в подтверждении.",
  block_deletion_request_changed: "Запрос удаления изменился. Обновите состояние блока.",
  block_deletion_terminal: "Этот запрос уже завершён или отменён. Обновите состояние блока.",
  block_deletion_pending: "Запрос на удаление уже открыт. Проверьте подтверждения и срок ожидания.",
  block_deletion_already_scheduled:
    "Удаление уже запланировано. До окончания срока его ещё можно отменить.",
  block_deletion_self_approval:
    "Второе подтверждение должен дать другой действующий председатель или заместитель.",
  block_deletion_approver_inactive:
    "Первый участник больше не имеет права подтверждать удаление. Обновите запрос.",
  queue_owner_managed: "Владельцы очереди определяются руководством команды.",
  support_owner_required: "Для подключения поддержки нужен действующий мастер IT или председатель.",
  task_season_required: "Укажите сезон задачи перед её закрытием или выставлением ККР.",
  task_season_correction_required:
    "Сезон уже назначен. Для его изменения используйте исправление сезона.",
  task_season_forbidden: "У вас нет права назначить сезон этой задачи.",
  task_season_scope: "Отдельный сезон можно назначить только задаче блока.",
  task_season_unavailable: "Выбранный сезон недоступен. Обновите список сезонов.",
  task_season_dates:
    "Плановое начало задачи позже конца выбранного сезона. Исправьте даты или выберите другой сезон.",
  task_start_after_deadline: "Начало задачи должно быть не позже дедлайна.",
  task_season_relations:
    "У связанных задач другой сезон или он ещё не указан. Сначала уберите несовместимые родительские, дочерние или другие связи.",

  no_chat: "Чат команды не подключён. Подключите его или создайте задачу без рассылки.",
  unsupported_scope: "Для этой команды рассылка в чат недоступна.",
  private_queue: "Задачи из закрытой очереди нельзя отправлять в общий чат.",
  binding_changed: "Привязка чата изменилась. Проверьте новый чат перед отправкой.",
  chat_unavailable: "Боту недоступен чат. Проверьте его права или подключите чат заново.",
  chat_audience_unavailable:
    "Список участников беседы пока недоступен. Проверьте чат позже или выключите рассылку.",
  chat_audience_changed:
    "Список адресатов изменился. Проверьте, кого отметит бот, и отправьте ещё раз.",
  bot_unavailable:
    "Связь с ботом выключена. Создайте задачу без рассылки или обратитесь к мастеру IT.",
  missing_vk: "Для рассылки нужны действующие связи VK у всех выбранных исполнителей.",
  chat_code_invalid: "Код подключения недействителен или истёк. Получите новый код.",
  chat_code_used: "Этот код подключения уже использован. Проверьте подключённый чат.",
  not_in_chat: "Бот или выбранный участник отсутствует в чате. Проверьте состав беседы.",
  recipient_missing: "Некого отметить. Проверьте список получателей и состав беседы.",
  chat_too_large:
    "В чате слишком много участников для одной рассылки. Выберите конкретных исполнителей.",
  payload_changed: "Содержимое рассылки изменилось. Обновите задачу и проверьте её состояние.",
  invalid_assignee:
    "Выбранный исполнитель недоступен для этой команды. Обновите список исполнителей.",
  announcement_not_pending:
    "Рассылка уже завершена, отменена или ожидает явного повтора. Обновите её состояние.",
  chat_lease_stale: "Статус отправки изменился. Бот сверит результат повторно.",
  chat_observation_stale: "Данные о доступе к беседе устарели. Повторите проверку подключения.",
  lease_held: "Сообщение уже отправляется. Дождитесь результата.",
  paused: "Отправка сообщений приостановлена. Дождитесь её возобновления.",
  random_id_conflict:
    "Не удалось согласовать повторную отправку сообщения. Обратитесь к мастеру IT.",
  retry_later: "Следующая попытка отправки запланирована. Подождите обновления статуса.",
  stale_lease:
    "Время подтверждения отправки истекло. Бот проверит состояние сообщения перед повтором.",
  author_not_admin: "Для привязки чата нужны права администратора беседы у вашего аккаунта VK.",
  bot_not_admin: "Для работы с чатом боту нужны права администратора беседы.",
  bot_removed: "Бота удалили из беседы. Добавьте его обратно и проверьте подключение чата.",
  expired: "Срок отправки сообщения истёк. Оно больше не будет отправляться автоматически.",
  members_unavailable: "Не удалось проверить состав беседы. Повторите попытку позже.",
  membership_changed: "Состав беседы изменился. Проверьте получателей перед повтором рассылки.",
  permission_denied: "Права на отправку сообщения изменились. Обновите данные и проверьте доступ.",
  rate_limited: "Достигнут лимит отправки сообщений. Повторите попытку позднее.",
  recipient_not_in_chat:
    "Выбранный исполнитель отсутствует в чате. Добавьте его в беседу перед повтором.",
  send_denied: "Боту запрещено отправлять сообщения в эту беседу. Проверьте настройки чата.",
  send_failed: "Не удалось отправить сообщение. Проверьте подключение чата и повторите попытку.",
  task_unavailable:
    "Задача больше недоступна для рассылки. Проверьте её состояние и доступ к очереди.",
  vk_timeout: "Не удалось дождаться ответа VK. Проверьте статус сообщения перед повтором.",
  vk_unavailable: "VK временно недоступен. Повторите попытку позднее.",
  vk_delivery_unconfirmed: "VK не подтвердил доставку. Проверьте беседу: сообщение могло прийти.",
  kkr_reminder_cooldown:
    "Напоминание уже отправлено. Повторить рассылку можно через три часа после отправки.",
  task_reminder_no_recipients: "В задаче нет исполнителей, которым можно отправить напоминание.",
  task_reminder_deadline_required: "Сначала укажите дедлайн задачи.",
  task_reminder_in_past: "Время отправки уже прошло. Укажите меньше дней до дедлайна.",
  guide_compile_busy: "Проверка оформления занята. Повторите через несколько секунд.",
  guide_compile_timeout:
    "Проверка оформления заняла слишком много времени. Разделите большую вставку на несколько блоков.",
  guide_embeds_disabled:
    "Редактирование оформленных вставок временно выключено. Ваш текст остаётся в редакторе.",
  guide_embeds_invalid: "Исправьте ошибки оформления и сохраните черновик перед публикацией.",
  guide_format_kind: "Оформленные вставки доступны только в гайдах блоков.",
  guide_image_type: "Выберите изображение поддерживаемого формата и загрузите его в этот гайд.",
  guide_invalid_unicode: "Текст содержит недопустимый символ. Удалите его и повторите сохранение.",
  accounting_scope_required: "Сначала привяжите очередь к источнику учёта работы.",
  active_block_leader: "Сначала снимите или передайте руководящую роль в блоке.",
  active_subevent_leader: "Действующий ответственный уже руководит подмероприятием.",
  self_leave_forbidden:
    "Для выхода из блока обратитесь к мастеру, его заместителю или руководителям HR.",
  checklist_only: "Этот пункт нельзя отметить: обновите описание и попробуйте снова.",
  comment_changed:
    "Комментарий изменился, пока вы ставили отметку. Проверьте пункт и отметьте его снова.",
  comment_deleted: "Комментарий уже удалён.",
  coefficient_overflow: "Коэффициент слишком велик для расчёта. Укажите меньшее значение.",
  formula_overflow:
    "С этими параметрами результат выходит за допустимый диапазон. Уменьшите множители.",
  invalid_formula_factors: "Проверьте, что для каждого признака задан множитель от 0 до 5.",
  task_backdating_disabled: "Ввод задач задним числом сейчас недоступен.",
  invalid_historical_dates: "Проверьте порядок дат и их соответствие выбранному сезону.",
  historical_completion_required: "Для положительной оценки укажите фактическую дату завершения.",
  invalid_completion_date:
    "Для зачтённой работы укажите дату от начала задачи до её закрытия включительно, по Москве.",
  completion_reason_required: "Укажите причину изменения даты выполнения.",
  control_epic_managed:
    "Эпик контроля ККР обновляется автоматически и закрывается вместе с сезоном.",
  control_queue_conflict:
    "Этот ключ зарезервирован для контроля ККР. Выберите другой ключ или обратитесь к председателю.",
  invalid_coefficient: "Коэффициент должен быть конечным неотрицательным числом.",
  missing_assessment:
    "Заполните часы и оценку для каждого исполнителя либо исключите его из расчёта.",
  task_access_approval_required:
    "Сначала запросите доступ к задаче у автора или владельца очереди.",
  contact_selection_changed:
    "Состав справочника изменился. Обновите страницу и выберите контакты заново.",
  task_close_author_only: "У вас нет прав на этот переход. Обратитесь к автору задачи.",
  kkr_date_reason_required: "Укажите причину изменения дат задачи.",
  task_not_closed: "Перед заполнением ККР нужно закрыть задачу.",
  task_cancelled: "Задача отменена и исключена из ККР.",
  backlog_has_no_assignees: "Исполнителей можно назначать на задачи, а не на бэклог.",
  backlog_has_no_subtasks: "Добавьте будущие задачи в список бэклога.",
  backlog_not_accountable: "Для бэклога ККР не рассчитывается.",
  backlog_work_fields: "Планируйте сроки и учитывайте работу в отдельной задаче из бэклога.",
  queue_move_unavailable:
    "Эта очередь не может принять задачу. Обновите список доступных очередей.",
  task_move_reason_required: "Укажите причину смены сезона при переносе задачи.",
  unauthenticated: "Сессия закончилась. Войдите снова.",
  forbidden: "Нет доступа к этому действию. Возможно, роль снята.",
  // A 403 whose answer has no detail. Every refusal of this API carries one, so this came from
  // something on the way (a proxy's own page) and says nothing about the role.
  forbidden_unexplained:
    "Запрос отклонён без пояснения (ошибка 403). Сообщите мастеру IT, что и когда вы делали.",
  queue_access_required: "Для этой очереди нужен доступ. Можно отправить запрос её владельцу.",
  task_type_conflict: "Сначала удалите связи, несовместимые с новым типом задачи.",
  task_epic_conflict: "У задачи уже есть эпик. Удалите прежнюю связь, чтобы выбрать другой.",
  task_parent_conflict:
    "У задачи уже есть родительская. Измените её в разделе «Родительская задача».",
  queue_key_conflict: "Этот ключ очереди уже занят. Выберите другой ключ.",
  // The service account owns no queue (backend/docs/SERVICE_ACCOUNT.md).
  queue_owner_required:
    "Очереди нужен владелец, а назначить некого: сначала назначьте председателя или мастера блока.",
  not_found: "Объект не найден или недоступен.",
  conflict: "Запись изменилась. Обновите данные и проверьте ввод.",
  revision_conflict: "Запись изменилась. Обновите данные и проверьте ввод.",
  legacy_task_statuses:
    "У старых назначений разные исходы. Выберите совместимое действие, чтобы сохранить историю.",
  season_closed: "Сезон закрыт: эти данные больше не меняются.",
  event_closed: "Мероприятие закрыто. Чтобы продолжить, председатель или его заместитель может открыть его снова.",
  subevent_series_used: "Эта серия отчётов уже занята другим подмероприятием. Выберите другую серию или создайте новую.",
  season_not_ready: "Сезон пока нельзя закрыть.",
  season_shorter_than_tasks:
    "Проверьте даты задач, заслуг, мероприятий и подмероприятий. Они должны укладываться в новый срок.",
  merit_season_dates:
    "Даты выдачи, дедлайна и выполнения заслуги или волонтёрской работы должны попадать в выбранный сезон.",
  merit_before_season: "Дата выдачи не может быть раньше начала сезона.",
  merit_completion_out_of_range:
    "Дата выполнения у каждого получателя должна быть не раньше выдачи и не позже конца сезона.",
  subevent_season_dates:
    "Одно из подмероприятий начинается или заканчивается позже конца выбранного сезона.",
  planned_exists: "Запланированный сезон уже есть.",
  final_report_exists: "Итоговый отчёт этого экземпляра уже есть.",
  invalid_input: "Проверьте введённые данные.",
  deadline_out_of_range: "Дедлайн должен быть не раньше начала работы и не позже конца сезона.",
  assigned_out_of_range: "Начало работы должно быть не позже дедлайна и конца сезона.",
  season_ended:
    "Сезон уже закончился: дедлайн в нём поставить нельзя. Оставьте дедлайн пустым или выберите другой сезон.",
  validation_error: "Проверьте введённые данные.",
  registration_attempt_limit:
    "Лимит пяти отправок исчерпан. Для повторной подачи нужен сброс счётчика руководством.",
  master_conflicts: "Порядок восстановления изменился. Обновите страницу архива.",
  archive_scope_mapping_required: "Порядок восстановления изменился. Обновите страницу архива.",
  chair_transfer_required: "Сначала передайте пост председателя.",
  restore_deputy_limit: "Все места заместителей заняты. Освободите место перед восстановлением.",
  leadership_change_forbidden:
    "Архивировать и восстанавливать заместителей председателя может только председатель.",
  already_chair: "Этот участник уже председатель.",
  already_member: "Участник уже в блоке.",
  block_requests_paused: "Приём заявок в блоки временно закрыт.",
  email_taken: "Эта почта уже зарегистрирована.",
  name_taken: "Блок с таким названием уже есть.",
  inactive_user: "Участник не активен: заявка не одобрена или аккаунт в архиве.",
  profcom_membership_required: "На эту должность можно назначить только участника Профкома.",
  block_membership_required: "Сначала нужно одобрить заявку на вступление в блок.",
  unknown_user: "Участник не найден.",
  deputy_limit: "Слишком много заместителей.",
  duplicate_users: "Один участник выбран дважды.",
  self_deputy: "Руководителя нельзя назначить своим заместителем.",
  identity_linked: "Этот аккаунт VK уже привязан к другому участнику.",
  vk_link_required:
    "Ваш VK ещё не привязан к аккаунту на сайте. Обратитесь к председателю или заму.",
  duplicate_files: "Один файл приложен дважды.",
  upload_transfer_failed: "Не удалось передать файл. Проверьте подключение и повторите загрузку.",
  upload_missing: "Файл не загрузился. Загрузите его снова.",
  upload_expired: "Время загрузки истекло. Загрузите файл снова.",
  unavailable: "Сервис временно недоступен. Повторите позже.",
  network_error: "Нет связи с сервером. Проверьте подключение и повторите.",
  timeout: "Сервер долго отвечает. Проверьте результат перед повтором.",
  duplicate_request_key:
    "Этот запрос уже отправлен с другими данными. Обновите страницу и проверьте результат.",
  unexpected: "Что-то пошло не так. Обновите страницу и повторите.",
  contract_mismatch: "Сервер ответил в неожиданном виде. Обновите страницу.",
  feedback_duplicate_key:
    "Этот запрос уже использован для другого обращения. Откройте форму заново.",
  support_queue_key_conflict: "Ключ очереди поддержки уже занят. Обратитесь к председателю.",
  template_archived: "Шаблон перенесён в архив. Выберите другой шаблон.",
  template_scope_mismatch: "Этот шаблон относится к другой команде. Выберите подходящий шаблон.",
  // A save refused because of its template (B6): the form offers to save without it.
  template_changed:
    "Шаблон изменили после того, как вы его подставили. Подставьте его заново или сохраните без шаблона.",
  template_unavailable: "Шаблон вам больше недоступен. Сохраните без шаблона или выберите другой.",
  pagination_error: "Не удалось загрузить список целиком. Обновите страницу.",
  // HereBot service API (backend/docs/BOT_API.md): the bot reads these, a page never should.
  bot_api_disabled: "Связь с ботом на сайте выключена.",
  bot_token_invalid: "Служебный токен бота не подходит.",
  payload_too_large: "Слишком большой запрос. Уменьшите объём данных.",
  link_code_invalid: "Код привязки не подошёл: он неверный, истёк или уже использован.",
  link_rate_limited: "Слишком много неудачных попыток привязки. Попробуйте позже.",
  vk_mismatch: "Аккаунт сайта создан входом через другой VK.",
  vk_taken: "Этот VK уже привязан к другому аккаунту сайта.",
  // The VK link through the bot (stage 2).
  bot_link_required: "Сначала привяжите бота ВКонтакте.",
  link_code_rate_limited: "Слишком много кодов за час. Подождите немного и получите код снова.",
  // Broadcasts through the bot (stage 4).
  broadcast_no_recipients: "Рассылку некому отправить: ни у кого не подключён бот ВКонтакте.",
  broadcast_not_sending: "Рассылка уже завершена или отменена.",
  broadcast_send_forbidden:
    "Отправлять рассылки могут председатель, замы и назначенные отправители. Попросите председателя или зама добавить вас в отправители.",
  broadcast_senders_forbidden: "Назначать отправителей рассылок могут только председатель и замы.",
  // The bot console (stage 5).
  bot_offline: "Бот сейчас не на связи: команда до него не дойдёт.",
  bot_command_pending: "Такая команда уже ждёт выполнения.",
  bot_command_rate_limited: "Бота перезапускали меньше двух минут назад. Подождите немного.",
  bot_console_vk_required: "Чтобы обновлять бота из консоли, привяжите свой VK к сайту.",
  bot_console_service_vk:
    "Сервисный аккаунт не может проверять, ставить и откатывать обновления: серверу обновлений нужен VK автора запроса, а у сервисного аккаунта его нет. Попросите мастера блока IT или сопровождающего бота.",
};

const BY_STATUS: Record<number, string> = {
  400: ERROR_TEXTS.invalid_input,
  401: ERROR_TEXTS.unauthenticated,
  403: ERROR_TEXTS.forbidden,
  404: ERROR_TEXTS.not_found,
  409: ERROR_TEXTS.conflict,
  413: "Файл слишком большой.",
  422: ERROR_TEXTS.invalid_input,
  429: "Слишком много попыток. Подождите и повторите.",
  503: ERROR_TEXTS.unavailable,
};

/** Codes after which rereading the data is the way on: the form offers «Обновить данные». */
const STALE = new Set(["conflict", "revision_conflict"]);
export const isStale = (error: unknown) => {
  const e = normalizeApiError(error);
  return e.status === 409 && STALE.has(e.code);
};

function withFields(e: ApiError) {
  if (e.code === "upload_transfer_failed" && [401, 403].includes(e.status))
    return "Сервис загрузки отклонил файл. Повторите загрузку; если ошибка сохраняется, сообщите руководству.";
  if (e.code === "upload_transfer_failed" && e.status >= 500)
    return "Сервис загрузки временно недоступен. Повторите загрузку позже.";
  if (
    e.code === "season_shorter_than_tasks" &&
    typeof e.fields.subject === "string" &&
    e.fields.subject
  )
    return `«${e.fields.subject}» выходит за новый срок окончания сезона. Проверьте даты или выберите более позднее окончание сезона.`;
  if (e.code === "subevent_season_dates" && typeof e.fields.subject === "string" && e.fields.subject)
    return `Подмероприятие «${e.fields.subject}» начинается или заканчивается позже конца выбранного сезона. Измените его даты или выберите другой сезон.`;
  if (e.code === "merit_season_dates" && typeof e.fields.subject === "string" && e.fields.subject)
    return `Проверьте даты работы «${e.fields.subject}». Выдача, дедлайн и выполнение у каждого получателя должны попадать в выбранный сезон.`;
  if (e.code === "deputy_limit" && typeof e.fields.limit === "number")
    return `Можно назначить не больше ${e.fields.limit} заместителей.`;
  if (
    e.code === "deadline_out_of_range" &&
    typeof e.fields.earliest === "string" &&
    typeof e.fields.latest === "string"
  )
    return `Дедлайн должен быть не раньше ${displayDate(e.fields.earliest)} и не позже ${displayDate(e.fields.latest)} (конец сезона), МСК.`;
  if (e.code === "assigned_out_of_range" && typeof e.fields.latest === "string")
    return `Начало работы должно быть не позже ${displayDate(e.fields.latest)}, МСК.`;
  if (e.code === "season_ended" && typeof e.fields.latest === "string")
    return `Сезон закончился ${displayDate(e.fields.latest)}, МСК: дедлайн в нём поставить нельзя. Оставьте дедлайн пустым или выберите другой сезон.`;
  return undefined;
}

/**
 * Text to show for an error. `overrides` give a screen its own text for a code or a status,
 * e.g. {401: "Неверная почта или пароль."} on the login form.
 */
export function userMessage(
  error: unknown,
  overrides: Partial<Record<string | number, string>> = {},
): string {
  const e = normalizeApiError(error);
  // Our own Russian text: a check in the client, a cancelled request, a broken list.
  if (e.code === "client_error") return e.message;
  const message =
    overrides[e.code] ??
    overrides[e.status] ??
    withFields(e) ??
    ERROR_TEXTS[e.code] ??
    (e.status === 403 && !e.explained ? ERROR_TEXTS.forbidden_unexplained : undefined) ??
    BY_STATUS[e.status] ??
    (e.status >= 500
      ? "Ошибка на сервере. Повторите позже."
      : "Не удалось выполнить действие. Повторите позже.");
  const stage = e.fields.upload_stage;
  if (stage === "intent") return `Не удалось начать загрузку файла. ${message}`;
  if (stage === "complete") return `Файл передан, но сохранение не завершено. ${message}`;
  return message;
}

/** The server's detail, for the collapsed «Подробнее»: only when it says something more. */
export function errorDetail(error: unknown): string | null {
  const e = normalizeApiError(error);
  if (e.code === "client_error" || !e.status || !e.message) return null;
  return `${e.code}: ${e.message}`;
}

const cyrillic = /[А-Яа-яЁё]/;
const latinWord = /[A-Za-z]{3,}/;
// Our texts show formats (vk.ru/имя, t.me/имя, @имя) and name services: neither is English.
const notProse = /\S*[./@]\S*|\b(?:VK|Telegram)\b/g;
const ours = (text: string) => cyrillic.test(text) && !latinWord.test(text.replace(notProse, " "));
const FIELD_TEXTS: Record<string, string> = {
  missing: "Заполните поле.",
  string_too_short: "Слишком короткое значение.",
  string_too_long: "Слишком длинное значение.",
  too_long: "Слишком много значений.",
  int_parsing: "Введите целое число.",
  int_type: "Введите целое число.",
  float_parsing: "Введите число.",
  greater_than_equal: "Значение слишком маленькое.",
  less_than_equal: "Значение слишком большое.",
  literal_error: "Выберите значение из списка.",
  enum: "Выберите значение из списка.",
  value_error: "Проверьте значение.",
};

/**
 * Text of one field error: from FastAPI (`type`, `msg`) or a string the server put into
 * `fields`. A server text in Russian only is ours, written for the screen; English is not.
 */
export function fieldMessage(item: unknown): string {
  if (typeof item === "string") return ours(item) ? item : "Проверьте значение.";
  const issue = (item ?? {}) as { type?: unknown; msg?: unknown };
  const text = String(issue.msg ?? "").replace(/^Value error, /, "");
  if (ours(text)) return text;
  return FIELD_TEXTS[String(issue.type ?? "")] ?? "Проверьте значение.";
}

/** One line per obstacle to closing a season, whose it is included (2.13, A-KKR-15). */
export function blockerText(b: SeasonBlocker): string {
  const subject = b.subject ? `«${b.subject}»` : "";
  const whose = b.assignee ? `, исполнитель: ${b.assignee}` : "";
  switch (b.kind) {
    case "unfinished_assignment":
      return `Не завершено назначение в задаче ${subject}${whose}`.trim();
    case "missing_assessment":
      return `Нет оценки назначения в задаче ${subject}${whose}`.trim();
    case "missing_final_report":
      return `Нет итогового отчёта ${b.owner_kind === "subevent" ? "подмероприятия" : "мероприятия"} ${subject}`.trim();
    case "previous_season_not_closed":
      return `Не закрыт предыдущий сезон ${subject}`.trim();
    default:
      return "Есть незавершённая работа сезона";
  }
}
