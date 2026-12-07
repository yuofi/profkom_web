type TourView = {
  anchor: string;
  prompt?: string;
};

type SiteTourStep = TourView & {
  title: string;
  body: string;
  points: readonly string[];
  to: string;
  follow?: { from: string | RegExp; link: string };
  views?: readonly (TourView & { path: RegExp; query?: string })[];
};

type TourLocation = { pathname: string; search: string };
const myTasks = "/tasks?mine=true&unfinished=true";
const todayLink = 'main a[href^="/calendar?view=day&date="]';
const calendarViews = 'main [role="group"][aria-label="Представление календаря"]';
const taskList = 'main table[aria-label="Список задач"]';
const block = /^\/blocks\/(?!requests\/?$)[^/]+\/?$/;
const event = /^\/events\/(?!new\/?$)[^/]+\/?$/;
const subevent = /^\/subevents\/[^/]+\/?$/;
const task = /^\/tasks\/(?!new\/?$|queues\/?$|unresolved\/?$)[^/]+\/?$/;
const blockLink = 'main ul[aria-label="Блоки Профкома"] a[href^="/blocks/"]';
const eventLink = 'main [aria-label="Лента мероприятий"] a[href^="/events/"]';
const subeventLink = 'main #subevents a[href^="/subevents/"]';
const subeventTasksLink = 'main nav[aria-label="Вкладки мероприятия"] a[href*="scope_kind=subevent"]';

export const siteTourSteps: readonly SiteTourStep[] = [
  {
    title: "Рабочее пространство",
    body: "Здесь собраны все твои ближайшие задачи.",
    points: [
      "Рядом с задачей видны её статус и срок. Нажми на название, чтобы открыть карточку.",
      "Отметь флажок, если хочешь видеть здесь и задачи, за которыми наблюдаешь.",
      "Перейдём в «Все мои задачи», чтобы посмотреть полный список.",
    ],
    to: "/",
    anchor: `main [aria-label="Задачи по срокам"] section:has(a[href="${myTasks}"])`,
  },
  {
    title: "Все мои задачи",
    body: "Ссылка из рабочего пространства открывает трекер с твоими незавершёнными задачами.",
    points: [
      "Здесь можно открыть любую строку, чтобы уточнить детали и сроки.",
      "Над списком видно, какие фильтры применены. К общему виду трекера вернёмся в конце гайда.",
    ],
    to: myTasks,
    anchor: taskList,
  },
  {
    title: "Сегодня",
    body: "Загляни сюда перед тем, как планировать день.",
    points: [
      "На шкале дня видны дедлайны задач, подмероприятия и доступные тебе созвоны.",
      "Запись открывает нужную задачу, подмероприятие или созвон. По ссылке «Весь календарь» перейдём к расписанию дня.",
      "Если есть заявки, которые ждут твоего ответа, они появятся в карточке «Требует решения».",
    ],
    to: "/",
    anchor: 'main section:has(> div[aria-label="Сегодняшний день"])',
  },
  {
    title: "День в календаре",
    body: "Это полный календарь на тот день, который ты открыл из рабочего пространства.",
    points: [
      "В расписании можно посмотреть время подмероприятий и созвонов, а также сроки задач.",
      "Через переключатель над расписанием можно открыть неделю или месяц. Время указано по Москве.",
    ],
    to: "/calendar?view=day",
    anchor: calendarViews,
    follow: { from: "/", link: todayLink },
  },
  {
    title: "Мои команды",
    body: "Возвращайся к своей работе через карточки «Мои блоки» и «Мои мероприятия».",
    points: [
      "Из «Моих блоков» можно сразу зайти на страницу команды. Рядом с названием указана твоя роль.",
      "Из «Моих мероприятий» открывается список подмероприятий. Там можно найти те, где ты отвечаешь за часть программы или помогаешь как организатор.",
      "Если ты ещё нигде не участвуешь, познакомься с командами через разделы «Блоки» и «Мероприятия» в меню.",
    ],
    to: "/",
    anchor: 'main [data-site-tour-anchor="my-teams"]',
  },
  {
    title: "Мой профиль",
    body: "Проверь, как тебя видят другие активисты.",
    points: [
      "В профиле хранятся имя, номер группы, контакты и фотография.",
      "Дальше откроем «Редактировать свои данные», а затем настройки уведомлений.",
    ],
    to: "/profile",
    anchor: 'main section:has(> div > a[href="/profile/edit"])',
  },
  {
    title: "Данные профиля",
    body: "Здесь можно исправить имя и группу, добавить контакты и поменять фотографию.",
    points: [
      "Отсюда же можно задать пароль для входа по почте.",
      "Изменения вступят в силу после сохранения. Для прохождения гайда ничего менять не нужно.",
    ],
    to: "/profile/edit",
    anchor: 'main form section:has(input[name="name"])',
  },
  {
    title: "Настройки профиля",
    body: "На этой странице можно привязать бота и настроить, что будет приходить в VK.",
    points: [
      "В «Уведомлениях вне сайта» выбери нужные типы оповещений и сохрани настройки.",
      "Внутренние уведомления всегда доступны по колокольчику на сайте.",
    ],
    to: "/profile/settings",
    anchor: "main #bot, main section h2",
  },
  {
    title: "Блоки",
    body: "Здесь можно познакомиться с командами Профкома.",
    points: [
      "Стрелка слева от названия блока раскрывает состав. Можно посмотреть мастера, его заместителей, HR и участников.",
      "Участники, отмеченные как «Новичок», — джуны этого блока.",
      "Само название блока открывает его страницу. Имя человека ведёт в его профиль, если он доступен.",
    ],
    prompt: "Попробуй раскрыть блок стрелкой.",
    to: "/blocks",
    anchor: 'main ul[aria-label="Блоки Профкома"] > li:first-child',
  },
  {
    title: "Карточка блока",
    body: "На странице блока есть описание, руководство и состав команды.",
    points: [
      "Здесь видно, кто отвечает за работу блока и с кем можно связаться.",
      "Гайд своего блока доступен его участникам. Если ты только знакомишься с командой, начни с описания и состава.",
      "Когда открыт приём, в карточке можно подать заявку в блок.",
    ],
    prompt: "Нажми на название блока, чтобы зайти в него.",
    to: "/blocks",
    anchor: 'main ul[aria-label="Блоки Профкома"] > li:first-child',
    follow: { from: "/blocks", link: blockLink },
    views: [{ path: block, anchor: 'main [aria-label="Действия блока"]' }],
  },
  {
    title: "Мероприятия",
    body: "Текущие мероприятия Профкома собраны в этом разделе.",
    points: [
      "«Сейчас идут» и «Ближайшие» помогают посмотреть программу по датам. Во вкладке «Все» можно вернуться к прошедшим событиям выбранного периода.",
      "«Я в команде» отмечает события, где ты участвуешь. Фильтр «С моим участием» оставляет такие события в каталоге.",
      "В карточке мероприятия указаны период, описание и главорги. Ниже расположен список подмероприятий.",
    ],
    to: "/events",
    anchor: 'main [aria-label="Лента мероприятий"] article:first-of-type, main [aria-label="Лента мероприятий"] li:first-of-type',
  },
  {
    title: "Подмероприятия",
    body: "Внутри большого мероприятия у каждого подмероприятия своя дата и команда.",
    points: [
      "«Ближайшие подмероприятия» показывает до четырёх текущих или будущих событий с датами.",
      "В полном списке «С моим участием» оставляет карточки, где у тебя есть роль. Плашка справа показывает эту роль.",
      "Нажми на название подмероприятия, чтобы посмотреть его анонс, время и команду.",
    ],
    prompt: "Открой любое мероприятие по названию.",
    to: "/events",
    anchor: 'main [aria-label="Лента мероприятий"] li:first-of-type',
    follow: { from: "/events", link: eventLink },
    views: [{ path: event, anchor: "main #subevents" }],
  },
  {
    title: "Карточка подмероприятия",
    body: "Это рабочая страница конкретной части программы и её команды.",
    points: [
      "В «Обзоре» можно посмотреть даты, анонс и состав. В команде указаны ответственные, организаторы и HR.",
      "Если видна вкладка «Задачи», открой её, чтобы перейти к работе команды.",
      "Рабочая информация, созвон и отчёты появляются у тех, кому они доступны.",
    ],
    prompt: "Выбери мероприятие, затем нажми на название одного из подмероприятий.",
    to: "/events",
    anchor: 'main [aria-label="Лента мероприятий"] li:first-of-type',
    follow: { from: event, link: subeventLink },
    views: [
      { path: event, anchor: subeventLink, prompt: "Открой подмероприятие по названию." },
      { path: subevent, anchor: 'main section:has(> div > nav[aria-label="Вкладки мероприятия"]), main nav[aria-label="Вкладки мероприятия"]' },
    ],
  },
  {
    title: "Задачи подмероприятия",
    body: "Вкладка «Задачи» открывает список задач этой команды.",
    points: [
      "При переходе фильтр выбирается автоматически, чтобы показать задачи этого подмероприятия.",
      "Если вкладки нет, работать с этим списком можно после получения доступа.",
    ],
    to: "/events",
    anchor: 'main [aria-label="Лента мероприятий"] li:first-of-type',
    follow: { from: subevent, link: subeventTasksLink },
    views: [
      { path: subevent, anchor: 'main nav[aria-label="Вкладки мероприятия"]' },
      { path: /^\/tasks\/?$/, query: "scope_kind=subevent", anchor: taskList },
    ],
  },
  {
    title: "Календарь",
    body: "Смотри день, неделю или месяц, когда нужно согласовать сроки и встречи.",
    points: [
      "По умолчанию видны «Мои записи». Переключись на «Все доступные», если нужно посмотреть больше.",
      "Фильтр «Мероприятие» собирает подмероприятия, созвоны и дедлайны одного события.",
      "Клик по записи открывает связанную страницу. Время указано по Москве.",
    ],
    to: "/calendar",
    anchor: calendarViews,
  },
  {
    title: "Гайды",
    body: "Здесь лежат инструкции на случай, когда нужно разобраться в подробностях.",
    points: [
      "Открыли «Общие документы». Здесь есть «Сайт Профкома: руководство участника» и «Как работать с трекером».",
      "Инструкции твоей команды можно открыть в карточке своего блока.",
      "Начни с оглавления открытого гайда, чтобы сразу перейти к нужному разделу.",
    ],
    to: "/materials?kind=general",
    anchor: 'main [data-site-tour-anchor="guide-filters"]',
  },
  {
    title: "Уведомления и помощь",
    body: "Колокольчик открывает последние уведомления. Из уведомления можно перейти к нужной записи.",
    points: [
      "Более ранние уведомления можно посмотреть в полном списке.",
      "Кнопка с жучком справа принимает сообщения об ошибках и предложения. Добавь название страницы и опиши, что получилось.",
      "Ответ на обращение появится в «Моих обращениях». К этому гайду можно вернуться по жёлтой звезде над жучком.",
    ],
    to: "/",
    anchor: 'button[aria-label^="Уведомления"][aria-haspopup="dialog"]',
  },
  {
    title: "Трекер",
    body: "Здесь можно собрать нужные задачи в один список.",
    points: [
      "Ищи по названию или ключу, например TASK-1. Фильтры по очереди и статусу помогают сузить список.",
      "В фильтре «Назначение» можно оставить только те задачи, в которых ты исполнитель.",
      "Подробная инструкция «Как работать с трекером» лежит в разделе «Гайды» → «Общие документы».",
    ],
    to: "/tasks",
    anchor: 'main div:has(> label > input[aria-label="Поиск задач"]):has(> details > summary[title="Добавить фильтр"])',
  },
  {
    title: "Карточка задачи",
    body: "Проверь, что нужно сделать, к какому сроку и кто отвечает за работу.",
    points: [
      "Срок и исполнители указаны в «Параметрах».",
      "Вопросы и итоговый файл оставляй в «Комментариях». Файл можно прикрепить к сообщению.",
      "Наблюдение помогает получать обновления, а избранное — сохранить ссылку на задачу.",
    ],
    prompt: "Нажми на название любой доступной задачи.",
    to: "/tasks",
    anchor: taskList,
    follow: { from: "/tasks", link: `${taskList} a[href^="/tasks/"]` },
    views: [{ path: task, anchor: 'main [role="tablist"]:has(#task-tab-comments)' }],
  },
];

const serviceProfile: Record<string, Pick<SiteTourStep, "body" | "points" | "anchor">> = {
  "/profile": {
    body: "Это профиль служебного аккаунта. У активистов здесь видны их данные и участие в Профкоме.",
    points: ["В профиле участника можно проверить имя, группу и контакты. Дальше покажем, где обычно редактируют эти данные."],
    anchor: 'main section:has(> div > a[href="/support"])',
  },
  "/profile/edit": {
    body: "На этой странице участники редактируют имя, группу, контакты и фотографию.",
    points: ["Данные root задаются на сервере. Поэтому здесь открыта карточка аккаунта для чтения."],
    anchor: "main header + section",
  },
  "/profile/settings": {
    body: "В настройках профиля участники выбирают каналы и типы уведомлений.",
    points: ["Привязку бота видят обычные участники. Уведомления на сайте можно открыть по колокольчику."],
    anchor: "main h1",
  },
};

export const serviceAccountTourSteps = siteTourSteps.map(step => ({ ...step, ...serviceProfile[step.to] }));

function matchesQuery(search: string, expected = "") {
  const params = new URLSearchParams(search);
  return [...new URLSearchParams(expected)].every(([name, value]) => params.get(name) === value);
}

export function siteTourView(step: SiteTourStep, { pathname, search }: TourLocation): TourView | undefined {
  const [path, query] = step.to.split("?");
  if (pathname === path && matchesQuery(search, query)) return step;
  return step.views?.find(view => view.path.test(pathname) && matchesQuery(search, view.query));
}

export function followSiteTourLink(step: SiteTourStep, pathname: string) {
  const follow = step.follow;
  if (!follow || !(typeof follow.from === "string" ? follow.from === pathname : follow.from.test(pathname))) return undefined;
  const href = document.querySelector<HTMLAnchorElement>(follow.link)?.getAttribute("href");
  return href?.startsWith("/") && !href.startsWith("//") ? href : undefined;
}
