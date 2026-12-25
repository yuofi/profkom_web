import type { Session } from "../../utils/api/contract";
import { getAdminTabRoute, getBroadcastsRoute, getEventCreateRoute, getPgasRoute } from "../../utils/routes";
import { can } from "../../utils/session";
import type { SiteTourStep } from "./siteTourSteps";

type HrRole = "master" | "deputy_master";

const blockRequests = "/blocks/requests";
const blocks = "/blocks";
const blockCatalogue = 'main ul[aria-label="Блоки Профкома"]';
const hrDecisions = 'main section[aria-label="Этап HR — моё решение"]';
const seasonList = "/seasons";
const seasonDetails = /^\/seasons\/(?!new\/?$|templates\/?$)[^/]+\/?$/;
const seasonNavigation = 'main nav[aria-label="Разделы сезона"]';
const chairMerit = "source_kind=chair_merit";
const adminTabAnchor = (tab: string) =>
  `main nav[aria-label="Администрирование"] a[href="${getAdminTabRoute(tab)}"]`;

/** Global administration steps follow the same capabilities as the working pages. */
export function getSiteTourRoleSteps(
  session: Session,
  { hrRole }: { hrRole?: HrRole } = {},
): SiteTourStep[] {
  const steps: SiteTourStep[] = [];
  const administersSite = can(session, "view_leadership");
  const viewsKkr = can(session, "view_summary") && can(session, "view_kkr");
  const service = session.service_account === true;
  // The working APIs identify HR through the configured block. For a combined role the
  // caller can pass that scoped assignment once the block DTO has loaded.
  const isHr = !!hrRole || (viewsKkr && can(session, "view_block_requests") && !administersSite);
  const managesIntake = (hrRole === "master" || (!hrRole && isHr) || service) && can(session, "assign_block_hr");

  if ((isHr || administersSite) && can(session, "view_block_requests")) {
    steps.push({
      group: "administration",
      to: blockRequests,
      anchor: hrDecisions,
      title: "Заявки в блоки",
      body: "Здесь можно сверить, на каком этапе находится заявка и кто принимает решение.",
      points: [
        isHr || service
          ? "В «Этап HR — моё решение» открой заявку, которую можно одобрить или отклонить. При отказе укажи причину."
          : "Решение председателя или заместителя доступно через 72 часа, если текущий этап ещё не пройден.",
        "В обычном блоке после HR решение принимает мастер или его заместитель. В HR-блоке достаточно одного решения HR.",
        "В «Истории» можно посмотреть обработанные заявки и причины отказов.",
      ],
    });
  }

  if (managesIntake) {
    steps.push({
      group: "administration",
      to: blockRequests,
      anchor: 'main header + section:has(> div > button[type="button"])',
      title: "Приём заявок в блоки",
      body: "В карточке «Приём заявок» можно приостановить или возобновить приём сразу во все блоки.",
      points: ["Заявки, поданные до паузы, остаются доступными для рассмотрения или отзыва."],
    });
  }

  if (can(session, "assign_block_hr")) {
    steps.push({
      group: "administration",
      to: blocks,
      anchor: blockCatalogue,
      title: "Назначение HR",
      body: "Открой действующий блок и нажми «Изменить HR блока» в карточке «Руководство».",
      points: [
        "Выбери участника или очисти выбор, чтобы снять назначение.",
        "В подмероприятии аналогичное действие «Изменить HR подмероприятия» находится в карточке «Команда».",
      ],
      follow: { from: blocks, link: `${blockCatalogue} a[href^="/blocks/"]` },
      views: [{ path: /^\/blocks\/(?!requests\/?$)[^/]+\/?$/, anchor: 'main button[aria-label="Изменить HR блока"]' }],
    });
  }

  if (can(session, "edit_participant_category")) {
    steps.push({
      group: "administration",
      to: "/contacts",
      anchor: 'main input[type="search"]',
      title: "Категория участника Профкома",
      body: "Найди человека в «Контактах» и нажми «Управление аккаунтом» на его карточке.",
      points: [
        "В разделе «Категория участника» выбери «Джуниор» или «Активист» и укажи причину смены.",
        "Эта категория действует во всём Профкоме. Отметку «Новичок» для отдельной команды меняют в составе блока.",
      ],
    });
  }

  if (can(session, "review_registrations")) {
    steps.push({
      group: "administration",
      to: getAdminTabRoute("registrations"),
      anchor: 'main [role="group"][aria-label="Статус регистраций"]',
      title: "Заявки на регистрацию",
      body: "В разделе «Администрирование» открой «Заявки на регистрацию» и разверни карточку, чтобы проверить данные.",
      points: [
        "Фильтры над списком переключают заявки, которые ждут решения, и уже обработанные.",
        "Если в карточке есть статус бота, одобрение доступно после настройки привязки. Для отказа укажи причину.",
      ],
    });
  }

  if (can(session, "view_leadership")) {
    const points = ["Из «Истории руководства Профкома» можно узнать, кто и когда занимал эти должности."];
    if (can(session, "manage_chair_deputies")) {
      points.push("В карточке «Заместители председателя» можно выбрать до трёх заместителей.");
    }
    if (can(session, "transfer_chair")) {
      points.push("«Передача поста» передаёт полномочия новому председателю и завершает назначения текущих заместителей.");
    }
    steps.push({
      group: "administration",
      to: getAdminTabRoute("leadership"),
      anchor: adminTabAnchor("leadership"),
      title: "Председатель и заместители",
      body: "В этом разделе виден текущий состав руководства Профкома.",
      points,
    });
  }

  if (can(session, "restore_account")) {
    const points = ["При восстановлении проверь назначения участника. Если должность мастера уже занята, сайт покажет варианты разрешения конфликта."];
    if (can(session, "archive_account")) {
      points.unshift("Чтобы архивировать доступный аккаунт, открой «Управление аккаунтом» в карточке человека в «Контактах». Архивация завершает его сессии.");
    }
    steps.push({
      group: "administration",
      to: getAdminTabRoute("accounts"),
      anchor: adminTabAnchor("accounts"),
      title: "Архив аккаунтов",
      body: "В архиве можно посмотреть выведенные из работы аккаунты и восстановить доступные.",
      points,
    });
  }

  if (can(session, "reset_password")) {
    steps.push({
      group: "administration",
      to: getAdminTabRoute("passwords"),
      anchor: adminTabAnchor("passwords"),
      title: "Временный пароль",
      body: "На вкладке «Сброс пароля» можно выдать временный пароль участнику.",
      points: [
        "Пароль показывается один раз. Передай его участнику лично.",
        "Открытые сессии участника завершатся. После входа сайт предложит сменить временный пароль.",
      ],
    });
  }

  if (can(session, "edit_former_contacts")) {
    steps.push({
      group: "administration",
      to: "/contacts/former",
      anchor: 'main header button[type="button"]',
      title: "Контакты бывших участников",
      body: "В «Бывших участниках» можно найти контактную карточку и проверить периоды участия.",
      points: ["Кнопка «Добавить бывшего участника» открывает форму новой карточки. Чтобы обновить данные, открой существующую запись."],
    });
  }

  if (can(session, "manage_pgas")) {
    steps.push({
      group: "administration",
      to: getPgasRoute(),
      anchor: 'main nav:has(a[href="/pgas?archive"]), main details:has(select[aria-label="Год документов"])',
      title: "Документы ПГАС",
      body: "Перед публикацией сверь название мероприятия, состав участников и период работы.",
      points: [
        "В режиме сбора проверь согласования во вкладке «Сбор». Согласованные документы можно перевести в «На подписании».",
        "В «Актуальных документах» при загрузке подписанного файла выбери соответствующую запись. Старые документы ищи в архиве по году и периоду.",
      ],
    });
  }

  if (can(session, "grant_pgas_admin")) {
    steps.push({
      group: "administration",
      to: getAdminTabRoute("pgas"),
      anchor: adminTabAnchor("pgas"),
      title: "Администраторы ПГАС",
      body: "На этой вкладке «Администрирования» можно выдать участнику право на редактирование документов ПГАС.",
      points: ["Над формой «Выдать право» виден список назначенных администраторов. В карточке каждого есть действие «Снять право»."],
    });
  }

  const sendsBroadcast = can(session, "send_broadcast");
  const managesSenders = can(session, "manage_broadcast_senders");
  if (sendsBroadcast || managesSenders) {
    const points = [];
    if (sendsBroadcast) {
      points.push("Перед подтверждением проверь текст и охват. Участники увидят сообщение на сайте, а у тех, кто подключил бота, оно появится и в VK.");
      points.push("В «Отправленных рассылках» можно посмотреть ход доставки.");
    }
    if (managesSenders) {
      points.push("В карточке «Отправители» можно выдать участнику право на рассылку или снять его.");
    }
    steps.push({
      group: "administration",
      to: getBroadcastsRoute(),
      anchor: sendsBroadcast ? 'main textarea[name="text"]' : "main form",
      title: "Рассылки Профкома",
      body: sendsBroadcast ? "На странице «Рассылки» можно подготовить объявление для всего Профкома."
        : "В разделе «Рассылки» находятся назначения отправителей.",
      points,
    });
  }

  if (can(session, "create_event")) {
    steps.push({
      group: "administration",
      to: "/events",
      anchor: `main header a[href="${getEventCreateRoute()}"]`,
      title: "Создание мероприятия",
      body: "На странице «Мероприятия» нажми «Создать мероприятие» и заполни данные события.",
      points: ["На карточке созданного события можно назначить руководителя и добавить подмероприятия."],
      views: [{ path: /^\/events\/new\/?$/, anchor: "main form" }],
    });
  }

  if (can(session, "create_chair_merit")) {
    steps.push({
      group: "administration",
      to: `/merits?${chairMerit}`,
      anchor: "main h1",
      title: "Заслуга председателя",
      body: "В «Учёте выполненной работы» выбери доступный сезон. Если сезон один, форма откроется сразу.",
      points: [
        "В форме «Учесть выполненную работу» выбери вид записи «Заслуга председателя».",
        "Укажи название, получателей, дату работы, часы и оценки. Начисление появится после сохранения записи.",
      ],
      views: [{
        path: /^\/seasons\/[^/]+\/merits\/?$/,
        query: chairMerit,
        anchor: 'main select:has(option[value="chair_merit"])',
      }],
    });
  }

  if (viewsKkr) {
    const points = [
      "Во вкладке «Участники и ККР» видны участники и начисления выбранного сезона.",
      "Открой «Заполнение ККР», чтобы найти работу, учёт которой ещё не завершён.",
    ];
    if (isHr || service) {
      points.push("В открытом сезоне или при подведении итогов кнопка «Призвать на заполнение» отправляет напоминания ответственным.");
    }
    if (can(session, "open_season") && can(session, "close_season")) {
      points.push("«Создать сезон» добавляет запланированный период. На его карточке в «Управлении сезоном» можно открывать сезон, начинать подведение итогов и закрывать его по мере готовности.");
    }
    steps.push({
      group: "administration",
      to: seasonList,
      anchor: 'main section[aria-label="Текущий сезон"]',
      title: "Сводка и заполнение ККР",
      body: "В «Сезоны и ККР» выбери нужный сезон, чтобы сверить начисления и статус учёта.",
      points,
      views: [{ path: seasonDetails, anchor: seasonNavigation }],
    });
  }

  return steps;
}
