import { AxiosError, AxiosHeaders, CanceledError } from "axios";
import { describe, expect, it } from "vitest";
import { ApiError, normalizeApiError } from "../request";
import { blockerText, ERROR_TEXTS, errorDetail, fieldMessage, isStale, userMessage } from "../messages";

const axiosError = (status: number | null, data?: unknown) =>
  new AxiosError("Request failed", undefined, undefined, undefined,
    status === null ? undefined : { status, statusText: "", headers: {}, config: { headers: new AxiosHeaders() }, data });

describe("userMessage (FIX_PLAN 2.13)", () => {
  it("shows the Russian text of every code, never the server message", () => {
    for (const [code, text] of Object.entries(ERROR_TEXTS)) {
      const shown = userMessage(new ApiError("Technical detail", 409, code));
      expect(shown, code).toBe(text);
      expect(shown).not.toContain("Technical");
    }
  });

  it("writes every text in Russian, addressing the user formally", () => {
    for (const [code, text] of Object.entries(ERROR_TEXTS)) {
      expect(text, code).toMatch(/[А-Яа-яЁё]/);
      expect(text, code).not.toMatch(/[A-Za-z]{3,}/);
      expect(text, code).not.toMatch(/(^|[^а-яё])(ты|тебя|тебе|твой|твоя|твоё|твои)([^а-яё]|$)/i);
      expect(text, code).toMatch(/\.$/);
    }
  });

  it("falls back to the status, then to a general text", () => {
    expect(userMessage(new ApiError("x", 401, "http_401"))).toBe(ERROR_TEXTS.unauthenticated);
    expect(userMessage(new ApiError("x", 403, "denied"))).toBe(ERROR_TEXTS.forbidden);
    expect(userMessage(new ApiError("x", 404, "http_404"))).toBe(ERROR_TEXTS.not_found);
    expect(userMessage(new ApiError("x", 413, "http_413"))).toBe("Файл слишком большой.");
    expect(userMessage(new ApiError("x", 429, "http_429"))).toMatch(/^Слишком много попыток/);
    expect(userMessage(new ApiError("x", 500, "http_500"))).toBe("Ошибка на сервере. Повторите позже.");
    expect(userMessage(new ApiError("x", 418, "http_418"))).toBe("Не удалось выполнить действие. Повторите позже.");
  });

  it("puts a screen's own text before the shared one", () => {
    const failure = new ApiError("Invalid credentials", 401, "unauthenticated");
    expect(userMessage(failure, { 401: "Неверная почта или пароль." })).toBe("Неверная почта или пароль.");
    expect(userMessage(failure, { unauthenticated: "Свой текст.", 401: "Другой." })).toBe("Свой текст.");
  });

  it("names the deputy limit the server sent", () => {
    expect(userMessage(new ApiError("At most 2", 422, "deputy_limit", { limit: 2 })))
      .toBe("Можно назначить не больше 2 заместителей.");
    expect(userMessage(new ApiError("At most", 422, "deputy_limit"))).toBe(ERROR_TEXTS.deputy_limit);
  });

  it("names the allowed deadline range the server sent, in Moscow time", () => {
    const text = userMessage(new ApiError("Dates", 422, "deadline_out_of_range", { deadline_at: "out_of_range", earliest: "2026-10-31T09:00:00+00:00", latest: "2026-12-31T20:59:59+00:00" }));
    expect(text.replace(/\u00a0/g, " ")).toBe("Дедлайн должен быть не раньше 31 окт. 2026 г., 12:00 и не позже 31 дек. 2026 г., 23:59 (конец сезона), МСК.");
    expect(userMessage(new ApiError("Dates", 422, "deadline_out_of_range"))).toBe(ERROR_TEXTS.deadline_out_of_range);
    expect(userMessage(new ApiError("Dates", 422, "assigned_out_of_range", { assigned_at: "out_of_range", latest: "2026-11-02T09:00:00+00:00" })).replace(/\u00a0/g, " "))
      .toBe("Начало работы должно быть не позже 2 нояб. 2026 г., 12:00, МСК.");
    expect(userMessage(new ApiError("Dates", 422, "season_ended", { deadline_at: "out_of_range", latest: "2026-10-30T20:59:59+00:00" })).replace(/\u00a0/g, " "))
      .toBe("Сезон закончился 30 окт. 2026 г., 23:59, МСК: дедлайн в нём поставить нельзя. Оставьте дедлайн пустым или выберите другой сезон.");
  });
  it("names the work that keeps a season from ending earlier", () => {
    expect(userMessage(new ApiError("Cannot shorten season before task deadline", 422, "season_shorter_than_tasks", { subject: "Работа" })))
      .toBe("«Работа» выходит за новый срок окончания сезона. Проверьте даты или выберите более позднее окончание сезона.");
    expect(userMessage(new ApiError("Cannot shorten", 422, "season_shorter_than_tasks"))).toBe(ERROR_TEXTS.season_shorter_than_tasks);
  });

  it("names the subevent blocking the transfer and provides a fallback", () => {
    const text = userMessage(new ApiError("Subevent dates exceed target season", 422, "subevent_season_dates", { subject: "Лекции" }));
    expect(text).toContain("Подмероприятие «Лекции»");
    expect(userMessage(new ApiError("Dates", 422, "subevent_season_dates"))).toBe(ERROR_TEXTS.subevent_season_dates);
  });

  it("keeps the client's own Russian text and hides a client defect", () => {
    expect(userMessage(new ApiError("Сначала обновите данные.", 409))).toBe("Сначала обновите данные.");
    expect(userMessage(new Error("Файл не выбран"))).toBe("Файл не выбран");
    expect(userMessage(new TypeError("Cannot read properties of undefined"))).toBe(ERROR_TEXTS.unexpected);
    expect(userMessage(new CanceledError())).toBe("Запрос отменён");
  });

  it("reads every answer of the server through one normalizer", () => {
    expect(userMessage(axiosError(null))).toBe(ERROR_TEXTS.network_error);
    expect(userMessage(axiosError(401, { detail: "Invalid credentials" }))).toBe(ERROR_TEXTS.unauthenticated);
    expect(userMessage(axiosError(422, { detail: [{ loc: ["body", "x"], msg: "Field required", type: "missing" }] })))
      .toBe(ERROR_TEXTS.validation_error);
    expect(userMessage(axiosError(409, { detail: { code: "season_closed", message: "Conflict: season is closed" } })))
      .toBe(ERROR_TEXTS.season_closed);
    expect(userMessage(axiosError(503, { detail: "VK ID is unavailable" }))).toBe(ERROR_TEXTS.unavailable);
  });

  it("does not blame a removed role for a 403 that came without any detail, and keeps «Подробнее»", () => {
    // Every refusal of this API carries a detail; a page of a proxy on the way does not.
    const html = "<html><head><title>403 Forbidden</title></head><body><center><h1>403 Forbidden</h1></center></body></html>";
    for (const data of [html, undefined, "", {}, { detail: null }, { message: "Forbidden" }]) {
      const failure = axiosError(403, data);
      expect(normalizeApiError(failure).explained, JSON.stringify(data)).toBe(false);
      expect(userMessage(failure), JSON.stringify(data)).toBe(ERROR_TEXTS.forbidden_unexplained);
      expect(errorDetail(failure)).toBe("http_403: Не удалось выполнить запрос");
    }
    expect(ERROR_TEXTS.forbidden_unexplained).toBe("Запрос отклонён без пояснения (ошибка 403). Сообщите мастеру IT, что и когда вы делали.");
    expect(ERROR_TEXTS.forbidden_unexplained).not.toMatch(/рол/);
    // The server's refusals keep their texts: by code, an old route's string, an unread blob.
    expect(userMessage(axiosError(403, { detail: { code: "forbidden", message: "Admin rights required", fields: {} } }))).toBe(ERROR_TEXTS.forbidden);
    expect(userMessage(axiosError(403, { detail: "Admin rights required" }))).toBe(ERROR_TEXTS.forbidden);
    expect(errorDetail(axiosError(403, { detail: "Admin rights required" }))).toBe("http_403: Admin rights required");
    expect(userMessage(axiosError(403, new Blob(['{"detail":"Forbidden"}'], { type: "application/json" })))).toBe(ERROR_TEXTS.forbidden);
    expect(userMessage(new ApiError("x", 403, "denied"))).toBe(ERROR_TEXTS.forbidden);
    // A screen's own text still comes first; other statuses without a detail keep theirs.
    expect(userMessage(axiosError(403, html), { 403: "Вход недоступен." })).toBe("Вход недоступен.");
    expect(userMessage(axiosError(404, html))).toBe(ERROR_TEXTS.not_found);
    expect(userMessage(axiosError(502, html))).toBe("Ошибка на сервере. Повторите позже.");
  });

  it("says who sends broadcasts and who names the senders", () => {
    const send = axiosError(403, { detail: { code: "broadcast_send_forbidden", message: "Broadcast sender rights required", fields: {} } });
    expect(userMessage(send)).toBe("Отправлять рассылки могут председатель, замы и назначенные отправители. Попросите председателя или зама добавить вас в отправители.");
    expect(errorDetail(send)).toBe("broadcast_send_forbidden: Broadcast sender rights required");
    const senders = axiosError(403, { detail: { code: "broadcast_senders_forbidden", message: "Only the chair and deputies manage broadcast senders", fields: {} } });
    expect(userMessage(senders)).toBe("Назначать отправителей рассылок могут только председатель и замы.");
  });

  it("offers a refresh only when the data changed", () => {
    for (const code of ["conflict", "revision_conflict"])
      expect(isStale(new ApiError("x", 409, code)), code).toBe(true);
    for (const [status, code] of [[409, "season_closed"], [409, "master_conflicts"], [409, "inactive_user"], [422, "conflict"], [409, "planned_exists"]] as const)
      expect(isStale(new ApiError("x", status, code)), code).toBe(false);
  });

  it("keeps the server detail for «Подробнее» only", () => {
    expect(errorDetail(new ApiError("Task not found", 404, "not_found"))).toBe("not_found: Task not found");
    expect(errorDetail(new ApiError("Сначала обновите данные."))).toBeNull();
    expect(errorDetail(axiosError(null))).toBeNull();
  });
});

describe("fieldMessage", () => {
  it("keeps a Russian field text and replaces an English one", () => {
    expect(fieldMessage("Неверный телефон")).toBe("Неверный телефон");
    expect(fieldMessage("Invalid phone")).toBe("Проверьте значение.");
    expect(fieldMessage("Неверный format")).toBe("Проверьте значение.");
    expect(fieldMessage({ type: "value_error", msg: "Value error, Пароль слишком короткий" })).toBe("Пароль слишком короткий");
    expect(fieldMessage({ type: "missing", msg: "Field required" })).toBe("Заполните поле.");
    expect(fieldMessage({ type: "string_too_long", msg: "String should have at most 200 characters" })).toBe("Слишком длинное значение.");
    expect(fieldMessage({ type: "something_new", msg: "Whatever" })).toBe("Проверьте значение.");
    expect(fieldMessage(undefined)).toBe("Проверьте значение.");
  });
  it("keeps format examples and service names in our texts", () => {
    const vk = "Укажите VK: ссылку vk.ru/имя, vk.ru/id123 или только имя профиля";
    const tg = "Укажите Telegram: @имя, имя или ссылку t.me/имя";
    expect(fieldMessage(vk)).toBe(vk);
    expect(fieldMessage({ type: "value_error", msg: `Value error, ${tg}` })).toBe(tg);
    expect(fieldMessage({ msg: "Укажите VK" })).toBe("Укажите VK");
    expect(fieldMessage("Укажите адрес example.com, а не format")).toBe("Проверьте значение.");
  });
});

describe("blockerText (A-KKR-15)", () => {
  const blocker = (kind: string, extra = {}) =>
    ({ kind, owner_kind: "task", owner_id: "task-7f3a", title: "Assignment task-7f3a", ...extra }) as never;

  it("names the task and whose work it is, never the identifiers", () => {
    const lines = [
      blockerText(blocker("unfinished_assignment", { subject: "Афиша", assignee: "Иван Петров" })),
      blockerText(blocker("missing_assessment", { subject: "Афиша", assignee: "Иван Петров" })),
      blockerText(blocker("missing_final_report", { owner_kind: "subevent", subject: "Лекции" })),
      blockerText(blocker("missing_final_report", { owner_kind: "event", subject: "Посвят" })),
      blockerText(blocker("previous_season_not_closed", { subject: "Осень" })),
    ];
    expect(lines).toEqual([
      "Не завершено назначение в задаче «Афиша», исполнитель: Иван Петров",
      "Нет оценки назначения в задаче «Афиша», исполнитель: Иван Петров",
      "Нет итогового отчёта подмероприятия «Лекции»",
      "Нет итогового отчёта мероприятия «Посвят»",
      "Не закрыт предыдущий сезон «Осень»",
    ]);
    for (const line of lines) expect(line).not.toMatch(/task-|Assignment/);
  });

  it("stays readable without the optional fields and for a new kind", () => {
    expect(blockerText(blocker("unfinished_assignment"))).toBe("Не завершено назначение в задаче");
    expect(blockerText(blocker("something_else"))).toBe("Есть незавершённая работа сезона");
  });
});
