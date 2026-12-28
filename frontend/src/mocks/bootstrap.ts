import { isDemoMode, practiceMode } from "../utils/demoData";

export async function startDevelopmentMocks(): Promise<void> {
  if (!practiceMode && !isDemoMode) return;
  const [{ installMockTransport }, { mockRoles, setCurrentPracticeTime }, { demoParticipantGuides }] = await Promise.all([
    import("./transport"),
    import("./fixtures"),
    import.meta.env.DEV ? import("./demoParticipantGuide") : Promise.resolve({ demoParticipantGuides: [] }),
  ]);
  setCurrentPracticeTime();
  const selected = practiceMode ? "organizer" :
    sessionStorage.getItem("profkom-demo-role") ??
    import.meta.env.VITE_DEMO_ROLE ??
    "organizer";
  // Local preview links switch only synthetic identities. Never carry the
  // viewer's permissions into an exercise or change a working session.
  const preview = new URLSearchParams(location.search).get("previewAs");
  if (preview === "master" || preview === "responsible" || preview === "activist") {
    sessionStorage.setItem("guide-preview-as", preview);
  }
  const viewer = practiceMode ?? sessionStorage.getItem("guide-preview-as");
  const practice = practiceMode;
  const lead = practice === "master" || practice === "responsible";
  const role = practice === "tracker" || viewer === "activist" ? "organizer" : lead || viewer === "master" || viewer === "responsible" ? "leader" : mockRoles.find((r) => r === selected) ?? "organizer";
  const selectedScenario = practiceMode ? "normal" :
    sessionStorage.getItem("profkom-demo-scenario") ?? "normal";
  const scenario =
    (["normal", "empty", "error", "conflict"] as const).find(
      (s) => s === selectedScenario,
    ) ?? "normal";
  const selectedBot = practiceMode ? "ok" : sessionStorage.getItem("profkom-demo-bot");
  const bot = (["ok", "none", "denied", "blocked", "off"] as const).find((b) => b === selectedBot);
  const guideDocuments = scenario === "normal" ? [
    { entry_id: 1, title: "День математика · Лекции и встречи", year: 2026, half_year: 2 as const,
      file_name: "Лекции.txt", file_url: new URL("./lecture.txt", import.meta.url).href,
      file_type: "text/plain", created_at: "2026-12-10T12:00:00Z", uploaded_by: null },
    { entry_id: 2, title: "Блок Инфо", year: 2026, half_year: 1 as const,
      file_name: "Инфо.txt", file_url: new URL("./info.txt", import.meta.url).href,
      file_type: "text/plain", created_at: "2026-05-30T12:00:00Z", uploaded_by: null },
  ] : undefined;
  const mock = installMockTransport(role, { scenario, bot, guideDocuments });
  if ((lead || viewer || role === "organizer") && scenario === "normal") {
    const {blocks, subevents, events, session, seasons} = mock.state;
    const after = (days:number) => new Date(Date.now()+days*86400000).toISOString();
    const {queues,people,tasks} = mock.state;
    const master = (practice ?? viewer) === "master";
    const responsible = (practice ?? viewer) === "responsible";
    if(responsible) queues.sort((a,b)=>Number(b.key==="INFO")-Number(a.key==="INFO"));
    if(master || responsible) {
      session.capabilities = session.capabilities.filter((cap) => !cap.startsWith("practice_kkr_"));
      session.capabilities.push(master ? "practice_kkr_block" : "practice_kkr_subevent");
      Object.assign(session.assignments![0], master
        ? {role:"master",scope_kind:"block",scope_id:"block-info"}
        : {role:"subevent_leader",scope_kind:"subevent",scope_id:"subevent-1"});
      events[0].leaders = [{...events[0].leaders[0],user:people[3]}];
      events[0].capabilities=[];
      if(master) {
        subevents[0].leaders = [{...subevents[0].leaders[0],user:people[2]}];
        subevents[0].capabilities=[];
      }else{
        blocks[0].master!.user=people[2];
        blocks[0].capabilities=["view_tasks"];
      }
    } else {
      blocks[0].members[0].block_category="member";
      const train=queues.find(q=>q.queue_id==="queue-block-info")!;
      Object.assign(train,{key:"TRAIN",name:"Учебная очередь"});
      session.capabilities.push("create_task","view_tasks");
    }
    if (practice === "tracker") {
      const task = tasks[0];
      task.created_at = task.updated_at = after(-1);
      task.allowed_statuses = ["open", "in_progress", "completed"];
      task.description.body = "Напиши короткую программу встречи со спикерами и придумай два вопроса. Оставь текст в комментарии и позови меня на проверку.";
      task.checklist = [
        {item_id:"agenda", text:"Сверить программу встречи с Иваном", checked:false},
        {item_id:"questions", text:"Подготовить два вопроса для спикеров", checked:false},
      ];
      mock.state.comments[0].content.body = "Программу подтвердили. Сначала лекция, потом вопросы из зала.";
      mock.state.comments[0].created_at = after(-0.5);
    }
    tasks[0].deadline_at=after(3);
    tasks[0].scope_title=subevents[0].title;
    events[0].starts_at = after(8);
    events[0].ends_at = after(9);
    subevents[0].starts_at = after(8);
    subevents[0].ends_at = after(9);
    if (Date.parse(seasons[1].ends_at)<Date.now()+10*86400000) seasons[1].ends_at=after(30);
  }
  if (scenario !== "empty") mock.state.materials.push(...demoParticipantGuides);
  if (new URLSearchParams(location.search).get("demoTour") === "new") {
    mock.state.session.site_tour_pending = true;
  }
}
