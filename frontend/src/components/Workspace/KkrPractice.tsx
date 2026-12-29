import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { rememberGuide } from "../../utils/guideResume";
import { practiceMode, nextKkr, resumeStep } from "../../utils/demoData";
import { useLocation, useNavigate } from "react-router-dom";
import { getMaterialRoute } from "../../utils/routes";
import { trackerPracticeSteps, type PracticeStep as Step } from "./trackerPracticeSteps";
import { placePractice, drawPracticeRing } from "./practiceLayout";
import { useSession } from "../../utils/session";
import {
  kkrPracticeRoles,
  TRACKER_GUIDE_MATERIAL_ID,
  TRACKER_PRACTICE_EVENT,
  KKR_GUIDE_MATERIAL_ID,
  KKR_PRACTICE_EVENT,
} from "./siteTourLaunch";
import { Glyph } from "./WorkspaceUI";
import s from "./SiteTour.module.css";
import k from "./KkrPractice.module.css";
import layout from "./WorkspaceLayout.module.css";

const roles = {
  master: ["Мастер блока", "Выдай задачу из блока «Инфо», затем повтори через трекер."],
  responsible: [
    "Ответственный за подмероприятие",
    "Начни с «Лекций и встреч», затем перейди в трекер.",
  ],
};
type Role = keyof typeof roles;
const tracker = practiceMode === "tracker";
const returnToTracker = tracker && !nextKkr;
const selected = practiceMode as Role;
const initial = selected && Object.hasOwn(roles, selected) ? selected : null;
const visible = (sel: string, root: ParentNode = document) =>
  Array.from(root.querySelectorAll<HTMLElement>(sel)).find((el) => el.getClientRects().length > 0);
const field = (s: string) => visible(s) as HTMLInputElement | undefined;
const inDialog = "dialog[open]";
const card = 'section[aria-label="Учёт работы и ККР"] button';
const row = 'dialog[open] ul[aria-label="Исполнители"]';
const chip = 'main [aria-label^="Статус задачи:"]';
const finish = 'dialog[open] button[type="submit"][form]';
const queue = 'select[name="queue"]';
const title = 'input[name="title"]';
const formButton = 'main form button[type="submit"]';
const composer = "#task-panel-comments form";
const sent = 'article[id^="task-comment-"]';
const ticket = () => /^\/tasks\/[A-Z]+-\d+$/.test(location.pathname);
const reportSaved = () => !!visible("dialog[open] [data-kkr-saved]");
const example = (name: string) =>
  window.dispatchEvent(new CustomEvent("kkr-example", { detail: name }));
function select(sel: string, value: string) {
  const el = field(sel);
  if (!el) return;
  el.value = value;
  el.dispatchEvent(new Event("change", { bubbles: true }));
}
function stepsFor(role: Role) {
  const steps: Step[] = [];
  const master = role === "master";
  let section = master ? "Задачи блока" : "Задачи мероприятия";
  function step(
    title: string,
    text: string,
    target: string,
    label?: string,
    action?: () => void,
    done?: () => boolean,
  ) {
    steps.push({ section, title, text, target, label, action, done });
  }
  function link(name: string, text: string, path: string, label: string, from = "main") {
    const sel =
      from === "aside"
        ? 'aside nav[aria-label="Основная навигация"] a[href="' + path + '"]'
        : from + ' a[href^="' + path + '"]';
    const focus =
      path === "/blocks/block-info"
        ? '[data-site-tour-anchor="my-teams"] div:has(> a[href="/blocks/block-info"])'
        : sel;
    step(
      name,
      text,
      focus,
      label,
      () => visible(sel)?.click(),
      () =>
        path === "/tasks"
          ? location.pathname === "/tasks" && !location.search.includes("scope_kind")
          : location.pathname === path.split("?")[0] &&
            (!path.includes("?") || location.search.includes(path.split("?")[1])),
    );
  }
  function issue() {
    step(
      "Проверь задачу",
      "Проверь очередь, сроки и исполнителей. Создай тикет кнопкой внизу формы. Все изменения останутся в этой вкладке.",
      formButton,
      "Создать задачу",
      () => visible(formButton)?.click(),
      ticket,
    );
  }
  if (master) {
    link(
      "Начни со своего блока",
      "В рабочем пространстве открой «Инфо» в разделе «Мои блоки». Здесь ты мастер. Сначала создадим короткую задачу для команды.",
      "/blocks/block-info",
      "Открыть блок",
    );
    link(
      "Задачи блока",
      "Под названием блока нажми «Задачи блока». Трекер сразу отфильтрует тикеты этой команды.",
      "/tasks?scope_kind=block&scope_id=block-info",
      "К задачам блока",
    );
  } else {
    link(
      "Найди мероприятие",
      "Ты отвечаешь за «Лекции и встречи». Начни с раздела «Мероприятия» в меню сайта.",
      "/events",
      "К мероприятиям",
      "aside",
    );
    link(
      "День математика",
      "Открой основное мероприятие. У каждого подмероприятия своя команда и своя очередь.",
      "/events/event-1",
      "Открыть мероприятие",
    );
    link(
      "Найди своё подмероприятие",
      "Выбери «Лекции и встречи». Обрати внимание на роль в углу карточки.",
      "/subevents/subevent-1",
      "К лекциям",
    );
    link(
      "Задачи подмероприятия",
      "Нажми «Задачи» в шапке подмероприятия. Так ты попадёшь в трекер с нужным фильтром.",
      "/tasks?scope_kind=subevent&scope_id=subevent-1",
      "К задачам",
    );
  }
  link(
    "Создай тикет команды",
    "Нажми «Создать задачу». Переход со страницы команды сразу задаёт нужную очередь.",
    "/tasks/new",
    "Открыть форму",
  );
  step(
    "Очередь уже выбрана",
    master
      ? "Проверь, что выбрана очередь INFO. Поручим Дарье собрать новости факультета. Подставь пример и проверь поля."
      : "Проверь очередь TASK и сезон Дня математика. Поручим Дарье согласовать темы лекций. Подставь пример и проверь поля.",
    queue,
    "Заполнить пример",
    () => example("short"),
  );
  step(
    "Первое поручение",
    "У задачи есть заголовок, описание, срок и исполнитель. Можно поправить текст. Дальше создадим задачу и посмотрим, какой ключ ей присвоит трекер.",
    title,
  );
  issue();
  step(
    "Тикет создан",
    "Ключ в шапке состоит из кода очереди и номера. По нему удобно найти задачу или отправить ссылку. Теперь выдадим второе поручение прямо из трекера.",
    'main nav[aria-label="Путь задачи"]',
  );
  section = "Трекер";
  link(
    "Второй путь через трекер",
    "Открой «Трекер» в меню сайта. Здесь можно завести задачу напрямую, даже если ты не заходил на страницу команды.",
    "/tasks",
    "В трекер",
    "aside",
  );
  link(
    "Новая задача",
    "Нажми «Создать задачу». На этот раз очередь выберем в самой форме.",
    "/tasks/new",
    "Открыть форму",
  );
  const queueId = role === "responsible" ? "queue-tasks" : "queue-block-info";
  const name = master ? "INFO · Инфо" : "TASK · Задачи встречи";
  step(
    "Выбери очередь",
    "В «Параметрах» выбери «" + name + "». Очередь определяет, в какую команду попадёт задача.",
    queue,
    "Выбрать " + name.split(" ")[0],
    () => select(queue, queueId),
    () => field(queue)?.value === queueId,
  );
  step(
    "Проверь сезон",
    role === "responsible"
      ? "Сезон подставляется из мероприятия. Название видно под очередью."
      : "Задачу блока можно создать без сезона, но до закрытия его придётся выбрать. Для упражнения оставь текущий сезон.",
    'select[name="season_id"], select[name="season"], aside[aria-label="Параметры новой задачи"] label:has(select[name="queue"]) + div',
  );
  section = "Постановка задачи";
  step(
    "Что такое бэклог",
    "Выбери «Бэклог» в поле «Тип задачи». Это информационный тикет для списка идей и задач на будущее. За него нет ККР.",
    'select[name="task_type"]',
    "Показать бэклог",
    () => select('select[name="task_type"]', "backlog"),
    () => field('select[name="task_type"]')?.value === "backlog",
  );
  step(
    "Верни обычную задачу",
    "У бэклога исчезли дедлайн и исполнители. Для афиши нужен конкретный результат, поэтому верни тип «Задача». Приоритет оставь средним.",
    'select[name="task_type"]',
    "Вернуть задачу",
    () => select('select[name="task_type"]', "task"),
    () => field('select[name="task_type"]')?.value === "task",
  );
  step(
    "Назови результат",
    "В заголовке коротко сформулируй, что нужно сделать. В описании укажи формат, содержание и способ сдачи. Заполни сам или подставь пример.",
    title,
    "Подставить пример",
    () => example("brief"),
  );
  step(
    "Описание и чеклист",
    "Исполнители увидят задание и смогут отмечать готовые пункты. Здесь нужны программа лекций и макет. Исходные материалы можно приложить ниже.",
    'section[aria-label="Описание новой задачи"] section:has(h2)',
  );
  step(
    "Укажи дедлайн",
    "При создании дата начала совпадает с датой выдачи. Для ККР учитываются оба дня по Москве. Поставь срок через неделю или выбери свой.",
    "input[name=deadline]",
    "Через неделю",
    () => example("deadline"),
    () => !!field("input[name=deadline]")?.value,
  );
  step(
    "Напоминание о сроке",
    "За два дня до дедлайна в 12:00 по Москве исполнителям приходит напоминание. Например, при сроке 24-го напоминание придёт 22-го. В учебной очереди рассылка отключена.",
    "input[name=deadline]",
  );
  step(
    "Назначь исполнителей",
    "Можно выбрать активистов из разных команд. В упражнении три исполнителя. Позже посмотрим, как исключить из учёта человека, попавшего в тикет по ошибке.",
    'aside[aria-label="Параметры новой задачи"] section:has(h3)',
    "Добавить троих",
    () => example("people"),
  );
  step(
    "Кто следит за задачей",
    "Наблюдатели получают уведомления об изменениях. ККР за наблюдение не начисляется. В этом примере поле можно оставить пустым.",
    'aside[aria-label="Параметры новой задачи"] section:has(h3) ~ section:has(h3)',
  );
  issue();
  section = "Работа и проверка";
  function status(name: string, text: string, value: string) {
    step(
      name,
      text,
      chip,
      value,
      () => {
        const button = visible(chip);
        if (button?.getAttribute("aria-expanded") !== "true") button?.click();
        requestAnimationFrame(() =>
          Array.from(document.querySelectorAll<HTMLButtonElement>("[role=menuitem]"))
            .find((b) => b.innerText.trim() === value)
            ?.click(),
        );
      },
      () =>
        visible(chip)?.getAttribute("aria-label") === "Статус задачи: " + value ||
        (value === "Закрыта" && !!visible("dialog[open] form")),
    );
  }
  function comment(key: string, name: string, text: string, count: number) {
    step(
      name,
      text,
      composer,
      "Подставить текст",
      () => example(key),
      () => document.querySelectorAll(sent).length >= count,
    );
    steps[steps.length - 1].actor = key === "feedback" ? "author" : "executor";
    step(
      "Отправь комментарий",
      "Текст можно изменить. Прикрепить файл можно скрепкой. Нажми «Добавить комментарий», чтобы сохранить сообщение в тикете.",
      composer + " button[type=submit]",
      "Отправить",
      () => visible(composer + " button[type=submit]")?.click(),
      () => document.querySelectorAll(sent).length >= count,
    );
    steps[steps.length - 1].actor = key === "feedback" ? "author" : "executor";
  }
  status(
    "Возьми задачу в работу",
    "У нового тикета статус «Открыта». Представь, что ты исполнитель. Нажми на статус в параметрах и выбери «В работе». Статус общий для всей команды.",
    "В работе",
  );
  comment(
    "draft",
    "Покажи промежуточный результат",
    "В комментариях команда может сообщить, что уже сделано. Напиши, что программу сверили и начали собирать макет.",
    1,
  );
  comment(
    "ping",
    "Призови автора",
    "Когда афиша готова, позови автора на проверку через «Призвать». В примере упоминание добавится вместе с текстом. Реального уведомления не будет.",
    2,
  );
  status(
    "Передай на проверку",
    "Результат есть в комментариях. Переведи тикет в «Выполнена». Теперь автор может проверить работу.",
    "Выполнена",
  );
  comment(
    "feedback",
    "Дай обратную связь",
    "Теперь ты автор. Время второй лекции изменилось. Напиши, что именно нужно поправить на афише.",
    3,
  );
  status(
    "Верни на доработку",
    "Комментарий сам по себе не меняет статус. Верни задачу в работу, чтобы команда увидела, что проверка ещё не пройдена.",
    "В работе",
  );
  comment(
    "fix",
    "Сообщи об исправлении",
    "Сообщи от лица Марии, что время исправлено. Она ещё сама придумала и нарисовала карту аудиторий, чтобы гостям было проще найти лекции.",
    4,
  );
  status(
    "Сдай повторно",
    "После доработки верни задачу на проверку. Для расчёта ККР важен последний переход в «Выполнена».",
    "Выполнена",
  );
  status(
    "Прими работу",
    "Как автор проверь результат и выбери «Закрыта». Откроется окно учёта работы. Если закрыть окно, к нему можно вернуться из тикета.",
    "Закрыта",
  );
  section = "Заполнение ККР";
  step(
    "Общие признаки",
    "Для афиши отметь творческий подход. Признаки общие для всех исполнителей. «Выполняется в определённое время» выбирай, когда важен конкретный момент. Например, провести квиз в 18:00. Сдать афишу до 18:00 — это просто дедлайн.",
    "dialog[open] fieldset:has([name=creative])",
    "Отметить",
    () => example("criteria"),
    () => !!field("dialog[open] [name=creative]")?.checked,
  );
  step(
    "Часы у каждого свои",
    "Запиши фактическое время каждого. Полтора часа можно ввести как 1,5. Если все работали поровну, удобно сначала заполнить часы и оценку для всех.",
    row + ' li:first-child label:has(input[aria-label^="Часы:"])',
    "Внести часы",
    () => example("hours"),
  );
  step(
    "Оцени результат",
    "За выполненное задание ставь 1. Оценку 1,5 ставь только тогда, когда активист по своей инициативе сделал что-то сверх плана и результат получился выдающимся. Если задание не выполнено, ставь 0, когда обошлось без последствий, и −1, если команда пострадала.",
    row + ' li:first-child > div:has([aria-label^="Оценка:"])',
    "Поставить оценки",
    () => example("grades"),
  );
  step(
    "Поясни оценку",
    "Комментарий необязателен. Марии поставили 1,5 за карту, которую она придумала сама. Карта получилась настолько удачной, что её использовали на всех площадках. Объясни это в комментарии.",
    row + " textarea",
    "Добавить пояснение",
    () => example("note"),
  );
  step(
    "Ноль или исключение",
    "Третий человек оказался в задаче по ошибке. Выбери «Исключить». В отличие от нулевой оценки, такое поручение не войдёт в статистику.",
    row + ' li:last-child label:has(input[aria-label^="Исключить"])',
    "Исключить",
    () => example("omit"),
    () => !!field(row + ' li:last-child input[aria-label^="Исключить"]')?.checked,
  );
  step(
    "Сверь баллы",
    "В столбце «ККР» баллы рассчитываются автоматически по часам, оценке, признакам и срокам. У исключённого исполнителя стоит прочерк. Попробуй изменить часы и сравнить результат.",
    row + " li:first-child output",
  );
  function save() {
    step(
      "Сохрани ККР",
      "Нажми «Сохранить ККР». Дождись подтверждения в окне. Если есть ошибка, её можно исправить прямо здесь.",
      finish,
      "Сохранить ККР",
      () => visible(finish)?.click(),
      reportSaved,
    );
    step(
      "ККР сохранён",
      "Данные записаны в учебный тикет. Закрой окно, чтобы увидеть сводку в задаче.",
      'dialog[open] [aria-label="Закрыть окно"]',
      "Закрыть окно",
      () => visible('dialog[open] [aria-label="Закрыть окно"]')?.click(),
      () => !visible(inDialog),
    );
  }
  save();
  section = "Исправления";
  step(
    "Открой оценки ещё раз",
    "Нажми на карточку «ККР заполнен». Если сразу после закрытия оценки не внесли, здесь будет «Заполнить ККР».",
    card,
    "Изменить ККР",
    () => visible(card)?.click(),
    () => !!visible(row),
  );
  step(
    "Добавь пропущенный признак",
    "Для афиши пришлось согласовать программу с приглашёнными лекторами извне. Отметь общение с людьми вне вуза и сравни баллы.",
    "dialog[open] label:has([name=external_communication])",
    "Отметить",
    () => example("correct"),
    () => !!field("dialog[open] [name=external_communication]")?.checked,
  );
  step(
    "Где изменить сроки",
    "Раскрой «Изменить даты задачи». Здесь можно поправить дату начала и дедлайн сразу для всех исполнителей.",
    "dialog[open] details:has([name=starts_at]) summary",
    "Открыть даты",
    () => visible("dialog[open] details:has([name=starts_at]) summary")?.click(),
    () => !!visible("dialog[open] details[open] input[name=starts_at]"),
  );
  step(
    "Исправь даты",
    "Дата начала служит датой выдачи для расчёта ККР. Дедлайн может совпадать с ней или быть позже. В примере мы начали вчера, а публикацию перенесли на три дня раньше.",
    "dialog[open] details:has([name=starts_at])",
    "Изменить даты",
    () => example("dates"),
  );
  step(
    "Объясни причину",
    "Укажи, почему сроки изменились. Это обязательное поле. Проверь новые начисления перед сохранением.",
    "dialog[open] textarea[name=completion_reason]",
  );
  save();
  section = "Итог";
  step(
    "Гайд пройден",
    "Ты создал задачу, проверил результат и сохранил ККР. В параметрах видны исправленные даты, в карточке ККР — итог учёта. Проверь, что новые даты совпали с договорённостью команды.",
    card,
    "Вернуться к тексту",
  );
  return steps;
}
const flow = tracker ? trackerPracticeSteps() : stepsFor(initial ?? "master");
function Welcome({
  close,
  forTracker,
  available,
}: {
  close: () => void;
  forTracker: boolean;
  available: Role[];
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [role, setRole] = useState<Role>(available[0] ?? "master");
  useEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close();
  }, []);
  return (
    <dialog
      data-practice-panel="welcome"
      ref={ref}
      className={s.welcome + " " + k.preview}
      onCancel={close}
      aria-label={forTracker ? "Интерактивный гайд по трекеру" : "Интерактивный гайд по ККР"}
    >
      <button className={s.close} aria-label="Закрыть" onClick={close}>
        <Glyph name="close" />
      </button>
      <div className={s.welcomeIcon}>
        <Glyph name="fact_check" />
      </div>
      {forTracker ? (
        <>
          <h2>Как сдать задачу в трекере</h2>
          <p>
            Ты помогаешь провести встречу со спикерами. Найди поручение Ивана, отметь готовые пункты
            и отправь ему результат.
          </p>
          <p>
            В конце попробуешь создать свой тикет. Все изменения останутся в этой вкладке. Сообщения
            участникам не уйдут.
          </p>
        </>
      ) : (
        <>
          <h2>От задачи до ККР</h2>
          <p>
            Все люди, задачи и начисления в этом примере вымышлены. Уведомления участникам не уйдут.
          </p>
          <div className={k.roles}>
            {available.map((id) => (
              <label key={id}>
                <input
                  type="radio"
                  name="role"
                  value={id}
                  checked={role === id}
                  onChange={() => setRole(id)}
                />
                <span>
                  <b>{roles[id][0]}</b>
                  <small>{roles[id][1]}</small>
                </span>
              </label>
            ))}
          </div>
        </>
      )}
      <div className={s.actions}>
        <button className={s.secondary} onClick={close}>
          Отмена
        </button>
        <button
          className={s.primary}
          onClick={() => {
            location.assign(
              "/training.html?lesson=" +
                (forTracker ? "tracker" : role) +
                (forTracker && available.length ? "&next=kkr" : ""),
            );
          }}
        >
          Начать гайд
        </button>
      </div>
    </dialog>
  );
}
export function KkrPractice() {
  const { session } = useSession();
  const allowed = kkrPracticeRoles(session);
  const [welcome, setWelcome] = useState<"tracker" | "kkr" | null>(null);
  const [index, setIndex] = useState(() => (initial || tracker ? 0 : -1));
  const [cursor, goTo] = useState(0);
  const pages = useRef(new Map<string, HTMLElement>());
  const addresses = useRef<string[]>([]);
  const past = useRef<HTMLDivElement>(null);
  const [small, collapse] = useState(false);
  const [host, mount] = useState<HTMLElement>(document.body);
  const [pos, position] = useState<ReturnType<typeof placePractice>>("br");
  const corner = useRef(pos);
  const guide = useRef<HTMLElement>(null);
  const ring = useRef<HTMLDivElement>(null);

  const [ready, setReady] = useState(false);
  const nav = useNavigate();
  const { key: routeKey } = useLocation();
  const [resume, resumeAt] = useState(() =>
    practiceMode && Number.isInteger(resumeStep) && resumeStep > 0 && resumeStep < flow.length
      ? resumeStep
      : 0,
  );
  const restoring = !!practiceMode && index >= 0 && index < resume;
  useLayoutEffect(() => {
    if (practiceMode && index >= 0)
      rememberGuide("profkomPractice", {
        lesson: practiceMode,
        next: nextKkr,
        index: restoring ? resume : cursor,
      });
  }, [routeKey, index, cursor, resume, restoring]);
  const previous = cursor < index;
  const step = index < 0 ? undefined : flow[cursor];
  const end = index === flow.length - 1;
  const next = useCallback(() => {
    goTo(index + 1);
    setIndex(index + 1);
  }, [index]);
  useEffect(() => {
    const open = () => {
      if (kkrPracticeRoles(session).length) setWelcome("kkr");
    };
    const openTracker = () => setWelcome("tracker");
    window.addEventListener(TRACKER_PRACTICE_EVENT, openTracker);
    window.addEventListener(KKR_PRACTICE_EVENT, open);
    return () => {
      window.removeEventListener(KKR_PRACTICE_EVENT, open);
      window.removeEventListener(TRACKER_PRACTICE_EVENT, openTracker);
    };
  }, [session]);
  useLayoutEffect(() => {
    if (!step) {
      pages.current.clear();
      return;
    }
    const outline = ring.current;
    const resetPanel = requestAnimationFrame(() => collapse(false));
    // Past steps never submit a second command. Keep live fields on the current
    // screen, including unsaved edits. When a screen has unmounted, show its
    // last local view without navigating away from a dirty form.
    const address = addresses.current[cursor];
    const archived =
      previous && address !== addresses.current[index] ? pages.current.get(address) : undefined;
    const container = past.current;
    if (archived && container) {
      container.replaceChildren(archived);
      container.hidden = false;
    }
    document.body.dataset.practiceActor = step.actor ?? "author";
    let last: HTMLElement | undefined,
      frame = 0;
    const draw = () => {
      if (!ring.current) return;
      if (last?.isConnected) drawPracticeRing(last, ring.current);
      else ring.current.hidden = true;
    };
    const place = () => {
      if (!guide.current || !last?.isConnected) return;
      corner.current = placePractice(last, guide.current, corner.current);
      position(corner.current);
      draw();
    };
    const resize = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    });
    if (guide.current) resize.observe(guide.current);
    window.addEventListener("scroll", draw, true);
    window.addEventListener("resize", place);
    const check = () => {
      const dialog = Array.from(
        document.querySelectorAll<HTMLDialogElement>("dialog[open]:not([data-practice-panel] *)"),
      ).find(
        (el) =>
          el.querySelector('ul[aria-label="Исполнители"]') ||
          el.querySelector("[data-kkr-editor]"),
      );
      mount(dialog ?? document.body);
      if (!previous && step.done?.()) {
        next();
        return;
      }
      const find = (selector: string) => visible(selector, archived);
      if (
        tracker &&
        !previous &&
        step.target.startsWith("main aside") &&
        !step.target.endsWith("summary")
      ) {
        const details = find('main aside[aria-label="Параметры задачи"] details:not([open])');
        details?.querySelector("summary")?.click();
      }
      const el =
        find(step.target) ??
        (step.target.startsWith("aside nav") ? find("aside details summary") : undefined);
      setReady(!!el || !step.action || step.target.startsWith("aside nav"));
      if (el === last) return;
      if (last) {
        resize.unobserve(last);
        last.removeAttribute("data-kkr-focus");
      }
      last = el;
      if (!el) {
        draw();
        return;
      }
      resize.observe(el);
      if (!previous) {
        const source =
          el.closest("dialog, [data-anchored-popover]") ??
          document.querySelector("main")?.parentElement;
        if (source) {
          const key =
            location.pathname +
            location.search +
            (tracker ? "#step-" + index : "") +
            (source.tagName === "DIALOG" ? "#kkr-" + step.section : "");
          addresses.current[index] = key;
          const copy = source.cloneNode(true) as HTMLElement;
          copy.querySelectorAll("dialog, [data-practice-panel]").forEach((node) => node.remove());
          const selects = source.querySelectorAll("select");
          copy.querySelectorAll("select").forEach((input, i) => {
            input.value = selects[i].value;
          });
          pages.current.set(key, copy);
        }
      }
      el.setAttribute("data-kkr-focus", "");
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    // Route changes, async content and edits can all complete a step. React
    // also updates input properties without changing the corresponding attribute.
    let pending = 0;
    const schedule = () => {
      if (pending) return;
      pending = requestAnimationFrame(() => {
        pending = 0;
        check();
      });
    };
    const observer = new MutationObserver((changes) => {
      if (changes.some(({ target }) => !(target instanceof Element ? target : target.parentElement)
        ?.closest("[data-practice-panel]"))) schedule();
    });
    observer.observe(document.body, {
      subtree: true, childList: true, characterData: true,
      attributeFilter: ["open", "hidden", "class", "aria-expanded", "aria-pressed", "aria-checked",
        "disabled", "checked", "value", "data-kkr-saved"],
    });
    const events = ["input", "change", "click", "toggle", "transitionend", "kkr-example", "resize"];
    events.forEach((type) => window.addEventListener(type, schedule, true));
    check();
    return () => {
      observer.disconnect();
      events.forEach((type) => window.removeEventListener(type, schedule, true));
      cancelAnimationFrame(pending);
      resize.disconnect();
      window.removeEventListener("scroll", draw, true);
      window.removeEventListener("resize", place);
      cancelAnimationFrame(resetPanel);
      if (outline) outline.hidden = true;
      cancelAnimationFrame(frame);
      last?.removeAttribute("data-kkr-focus");
      delete document.body.dataset.practiceActor;
      if (container) {
        container.hidden = true;
        container.replaceChildren();
      }
    };
  }, [index, cursor, host, next, previous, step, routeKey]);
  const advance = useCallback(() => {
    if (!step) return;
    if (previous) {
      goTo(cursor + 1);
      return;
    }
    if (end) {
      location.assign(
        getMaterialRoute(returnToTracker ? TRACKER_GUIDE_MATERIAL_ID : KKR_GUIDE_MATERIAL_ID),
      );
      return;
    }
    if (step.target.startsWith("aside nav") && !visible(step.target)) {
      nav(step.target.includes("/events") ? "/events" : "/tasks");
      return;
    }
    if (step.done?.()) {
      next();
      return;
    }
    step.action?.();
    if (!step.done || (step.actor && step.target === composer)) next();
    else if (step.done()) next();
  }, [step, previous, cursor, end, nav, next]);

  // Only the isolated training document has the mock transport and a nonzero
  // resume position. Rebuild its fixtures via the same actions as the guide.
  useEffect(() => {
    if (!restoring || !step || !practiceMode) return;
    const timeout = window.setTimeout(() => resumeAt(0), 4500);
    let frame = 0;
    const run = () => {
      if (!visible(step.target) && !step.target.startsWith("aside nav")) {
        frame = requestAnimationFrame(run);
        return;
      }
      advance();
    };
    const delay = window.setTimeout(run, 110);
    return () => {
      clearTimeout(delay);
      clearTimeout(timeout);
      cancelAnimationFrame(frame);
    };
  }, [restoring, step, advance]);
  if (welcome && (welcome === "tracker" || allowed.length))
    return (
      <Welcome
        available={allowed}
        forTracker={welcome === "tracker"}
        close={() => setWelcome(null)}
      />
    );
  if (!step) return null;
  return createPortal(
    <div data-practice-panel={tracker ? "tracker" : "kkr"} className={k.layer}>
      <div className={k.past + " " + layout.controls} hidden inert ref={past} />
      {restoring && (
        <div role="status" className={k.restoring}>
          Возвращаемся к шагу «{flow[resume].title}»…
        </div>
      )}
      <div data-guide-ring="" ref={ring} hidden className={k.ring} aria-hidden="true" />
      <section
        ref={guide}
        inert={restoring}
        onPointerDown={tracker ? (event) => event.stopPropagation() : undefined}
        className={[
          s.panel,
          k.guide,
          pos[0] === "t" ? k.top : "",
          pos[1] === "l" ? k.left : "",
          small ? k.compact : "",
        ].join(" ")}
        aria-label={tracker ? "Гайд по трекеру" : "Гайд по ККР"}
        data-step={cursor}
      >
        <header>
          <span>
            {tracker ? "Трекер" : "ККР"} · {step.section}
            {previous ? " · Просмотр" : ""}
          </span>
          <button
            aria-label={small ? "Развернуть гайд" : "Свернуть гайд"}
            onClick={() => collapse(!small)}
          >
            <Glyph name={small ? "expand_less" : "expand_more"} />
          </button>
          <button
            aria-label="Закрыть гайд"
            onClick={() => {
              location.assign(
                getMaterialRoute(tracker ? TRACKER_GUIDE_MATERIAL_ID : KKR_GUIDE_MATERIAL_ID),
              );
            }}
          >
            <Glyph name="close" />
          </button>
        </header>
        {!small && (
          <>
            <progress
              className={s.progress}
              value={cursor + 1}
              max={flow.length}
              aria-label="Прогресс"
            />
            <div key={cursor} className={s.panelBody} aria-live="polite">
              <h2>{step.title}</h2>
              <p>{step.text}</p>
            </div>
            <footer className={s.actions}>
              {tracker && !returnToTracker && end && !previous && (
                <button
                  className={s.secondary}
                  onClick={() => location.assign(getMaterialRoute(TRACKER_GUIDE_MATERIAL_ID))}
                >
                  К статье
                </button>
              )}
              {cursor > 0 ? (
                <button className={s.secondary} onClick={() => goTo(cursor - 1)}>
                  <Glyph name="arrow_back" />
                  Назад
                </button>
              ) : (
                <span />
              )}
              <button className={s.primary} disabled={!ready && !previous} onClick={advance}>
                {previous
                  ? "Дальше"
                  : returnToTracker && end
                    ? "К статье"
                    : (step.label ?? "Дальше")}
              </button>
            </footer>
          </>
        )}
      </section>
    </div>,
    host,
  );
}
