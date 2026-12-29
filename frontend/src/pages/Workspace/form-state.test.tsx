// @vitest-environment jsdom
import { act, useState } from "react";
import { Link, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { installMockTransport } from "../../mocks/transport";
import { mountWorkspace, settle, change, field, pick, submit, waitForPage } from "../../test/workspace";
import { ActionForm } from "../../components/Workspace/ActionForm";
import { EventEditPage } from "./EventPages";
import { BlockPage } from "./MembershipPages";
import { AccountStatePage } from "./SessionPages";
import { MeetingPage } from "./ReportPages";
import { SeasonPage } from "./SeasonPages";
import { seasonsApi } from "../../utils/api/seasons.api";
import type { directoryApi } from "../../utils/api/directory.api";
import { eventsApi } from "../../utils/api/events.api";
import { QueryState } from "../../components/Workspace/WorkspaceUI";
import { ApiError } from "../../utils/api/request";
import { MeritForm } from "./MeritPages";
import { ProfileAvatarDraft } from "../../components/Workspace/ProfileAvatarDraft";
import { filesApi } from "../../utils/api/files.api";
import { MaterialsPage } from "./MaterialPages";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let mock: ReturnType<typeof installMockTransport> | undefined;
afterEach(async () => { await page?.cleanup(); page = undefined; mock?.restore(); mock = undefined; vi.restoreAllMocks(); });

async function clickButton(container: ParentNode, text: string) {
  const button = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === text);
  if (!button) throw Error(`Missing button: ${text}`);
  await act(async () => button.click()); await settle();
}
const acknowledge = (form: HTMLFormElement) => clickButton(form, "Сохранить мой ввод с обновлённой версией");

it.each(["event", "block", "registration", "meeting", "season", "decisions"] as const)("A05: %s retains its draft through 409, refresh, consent and retry", async (kind) => {
  const role = kind === "registration" ? "pending" : "chair";
  mock = installMockTransport(role, { delay: 0 });
  if (kind === "registration") mock.state.registration.fields.no_patronymic = true;
  if(kind==="decisions") { const original=seasonsApi.summary;vi.spyOn(seasonsApi,"summary").mockImplementation(async id=>({...await original(id),state:"approved"}));const originalSave=seasonsApi.decisions;vi.spyOn(seasonsApi,"decisions").mockImplementation(async (...args)=>({...await originalSave(...args),state:"approved"})); }
  const routes = {
    event: ["/events/event-1/edit", "/events/:id/edit", <EventEditPage />, "description"],
    block: [`/blocks/${mock.state.blocks[0].block_id}`, "/blocks/:id", <BlockPage />, "body"],
    registration: ["/", "/", <AccountStatePage />, "phone"],
    meeting: ["/meetings/subevent/subevent-1", "/meetings/:kind/:id", <MeetingPage />, "title"],
    season: ["/seasons/season-1", "/seasons/:id", <SeasonPage />, "title"],
    decisions: ["/seasons/season-1", "/seasons/:id", <SeasonPage />, "reason"],
  } as const;
  const [path, route, element, name] = routes[kind];
  page = await mountWorkspace(<Routes><Route path={route} element={element} />{kind === "event" && <Route path="/events/:id" element={<p>Страница мероприятия <Link to="/events/event-1/edit">Изменить мероприятие</Link></p>} />}</Routes>, { role, path });
  await settle(); await settle();
  if (kind === "event") await waitForPage(page!, () => !!page!.container.querySelector('textarea[name="description"]'));
  if (kind === "season") { await act(async () => page!.container.querySelector<HTMLButtonElement>('button[aria-label="Редактировать сезон"]')!.click());await settle(); }
  if (kind === "decisions") { await act(async()=>page!.container.querySelector<HTMLButtonElement>('button[aria-label^="Изменить отметки:"]')!.click());await waitForPage(page!,()=>!!document.querySelector('[data-mark-menu]'));await act(async()=>document.querySelector<HTMLButtonElement>('[data-mark-menu] [aria-checked="true"]')!.click());await waitForPage(page,()=>!!document.querySelector('[data-anchored-popover] input[name="reason"]')); }
  if (kind === "registration") {
    const editor = page.container.querySelector("form")!;
    await submit(editor); await waitForPage(page); await submit(editor); await waitForPage(page);
  }
  const form = kind === "event" ? Array.from(page.container.querySelectorAll("form")).find((f) => f.querySelector<HTMLInputElement>('[name="title"]')?.value === mock!.state.events[0].title && f.querySelector('[name="description"]'))! : field(kind==="decisions"?document:page.container,name).closest("form")!;
  await change(field(form, name), "МОЙ НЕСОХРАНЁННЫЙ ТЕКСТ");
  if (kind === "season") await change(field(form, "reason"), "Уточнение плановых дат");
  const record = kind === "event" ? mock.state.events[0] : kind === "block" ? mock.state.blocks[0] : kind === "registration" ? mock.state.registration : kind === "meeting" ? mock.state.meetings[0] : mock.state.seasons.find((s) => s.season_id === "season-1")!;
  let latestRevision: number;
  if (kind === "decisions") latestRevision = (await seasonsApi.decisions("season-1", mock.state.people[0].user_id!, { expected_version: 1, decisions: [], reason: "Другой редактор" })).version;
  else latestRevision = ++record.revision;
  await submit(form);
  expect(form.querySelector('[role="alert"]'), page.container.textContent ?? "").not.toBeNull();
  await clickButton(form, "Обновить данные");
  expect(form.isConnected).toBe(true);
  expect(field(form, name).value).toBe("МОЙ НЕСОХРАНЁННЫЙ ТЕКСТ");
  const mutations = () => [...mock!.adapter.history.post, ...mock!.adapter.history.patch, ...mock!.adapter.history.put].filter((r) => r.data && /expected_revision|expected_version/.test(r.data));
  const beforeConsent = mutations().length;
  await submit(form);
  expect(mutations()).toHaveLength(beforeConsent);
  await acknowledge(form);
  await submit(form);
  expect(mutations()).toHaveLength(beforeConsent + 1);
  const payload = JSON.parse(mutations().at(-1)!.data);
  expect(payload.expected_revision ?? payload.expected_version).toBe(latestRevision);
  expect(form.querySelector('[role="alert"]'), page.container.textContent ?? "").toBeNull();
  // GL-32: a saved event opens its page in place of the spent editor; a new edit reads it anew.
  if (kind === "event") {
    await waitForPage(page!, () => !!page!.container.textContent?.includes("Страница мероприятия"));expect(form.isConnected).toBe(false);
    await act(async () => page!.container.querySelector<HTMLAnchorElement>('a[href="/events/event-1/edit"]')!.click());
    await waitForPage(page!, () => !!page!.container.querySelector('textarea[name="description"]'));
    expect(page.container.textContent).not.toContain("Запись изменилась на сервере");
  }
  if (kind === "season") { await act(async () => page!.container.querySelector<HTMLButtonElement>('button[aria-label="Редактировать сезон"]')!.click());await settle(); }
  // A saved closed-season correction closes its popover; the next correction opens a fresh one.
  if (kind === "decisions") { expect(form.isConnected).toBe(false);await act(async()=>page!.container.querySelector<HTMLButtonElement>('button[aria-label^="Изменить отметки:"]')!.click());await waitForPage(page!,()=>!!document.querySelector('[data-mark-menu]'));await act(async()=>document.querySelector<HTMLButtonElement>('[data-mark-menu] [aria-checked="true"]')!.click());await waitForPage(page!,()=>!!document.querySelector('[data-anchored-popover] input[name="reason"]')); }
  const repeatedForm = kind === "season" || kind === "event" ? field(page.container,name).closest("form")! : kind === "decisions" ? field(document,name).closest("form")! : form;
  await change(field(repeatedForm, name), "ПОВТОРНОЕ СОХРАНЕНИЕ");
  if (kind === "season") await change(field(repeatedForm, "reason"), "Повторное уточнение плановых дат");
  await submit(repeatedForm);
  expect(mutations()).toHaveLength(beforeConsent + 2);
  const repeated = JSON.parse(mutations().at(-1)!.data);
  expect(repeated.expected_revision ?? repeated.expected_version).toBe(latestRevision + 1);
  expect(repeatedForm.querySelector('[role="alert"]')).toBeNull();
});

it("PF-02: a removed meeting announcement can be announced again at once", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  page = await mountWorkspace(<Routes><Route path="/meetings/:kind/:id" element={<MeetingPage />} /></Routes>, { path: "/meetings/subevent/subevent-1" });
  await waitForPage(page!, () => !!page!.container.querySelector('input[name="title"]'));
  const remove = () => [...page!.container.querySelectorAll<HTMLButtonElement>('button[type="submit"]')].find(button => button.textContent === "Снять объявление");
  expect(remove()).toBeDefined();
  // Over a real network the reread of the meeting lands after the form has restarted.
  const real = eventsApi.meeting, held: (() => void)[] = [];let holding = true;
  vi.spyOn(eventsApi, "meeting").mockImplementation((kind, id) => holding ? new Promise((resolve, reject) => { held.push(() => { real(kind, id).then(resolve, reject); }); }) : real(kind, id));
  await submit(remove()!.closest("form")!);await settle();
  // The removal is confirmed first (EV): the answer button sends it.
  await act(async () => [...page!.container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Да, снять")!.click());await settle();
  expect(remove()).toBeUndefined();
  await act(async () => { holding = false;held.splice(0).forEach(release => release()); });await waitForPage(page!);
  expect(mock.state.meetings.some(item => item.owner_id === "subevent-1")).toBe(false);
  const form = field(page.container, "title").closest("form")!;
  expect(form.textContent).not.toContain("Запись изменилась на сервере");
  await change(field(form, "title"), "Новый созвон");await change(field(form, "starts"), "2026-11-02T18:00");await change(field(form, "url"), "https://example.com/new");
  await submit(form);await waitForPage(page!);
  expect(form.querySelector('[role="alert"]'), page.container.textContent ?? "").toBeNull();
  expect(mock.state.meetings.find(item => item.owner_id === "subevent-1")?.title).toBe("Новый созвон");
});

it("A05: background revisions do not silently authorize overwriting a draft", async () => {
  const save = vi.fn(async () => {});
  function Probe() {
    const [revision, setRevision] = useState(1);
    return <><button onClick={() => setRevision(2)}>External update</button><ActionForm revision={revision} fields={[{ name: "title", label: "Название", value: revision === 1 ? "Старое" : "Серверное" }]} onSubmit={save} onConflict={() => {}} /></>;
  }
  page = await mountWorkspace(<Probe />);
  await change(field(page.container, "title"), "Мой черновик");
  await clickButton(page.container, "External update");
  const form = page.container.querySelector("form")!;
  expect(form.textContent).toContain("Серверное");
  expect(field(form, "title").value).toBe("Мой черновик");
  await submit(form);
  expect(save).not.toHaveBeenCalled();
  await acknowledge(form); await submit(form);
  expect(save).toHaveBeenCalledWith({ title: "Мой черновик" }, 2);
});

it("A05: a successful no-op cannot pre-authorize a later external revision", async () => {
  const save = vi.fn(async () => ({ revision: 1 }));
  function Probe() {
    const [revision, setRevision] = useState(1);
    return <><button onClick={() => setRevision(2)}>External update</button><ActionForm revision={revision} fields={[{ name: "title", label: "Название", value: "Прежнее" }]} onSubmit={save} onConflict={() => {}} /></>;
  }
  page = await mountWorkspace(<Probe />);
  const form = page.container.querySelector("form")!;
  await submit(form);
  expect(save).toHaveBeenCalledTimes(1);
  await change(field(form, "title"), "Новый ввод");
  await clickButton(page.container, "External update");
  await submit(form);
  expect(save).toHaveBeenCalledTimes(1);
  expect(form.textContent).toContain("Запись изменилась на сервере");
});

it("A05: a failed refresh retains the same editor; a denied read removes it", async () => {
  function Probe() {
    const [error, setError] = useState<unknown>(null);
    return <><button onClick={() => setError(new ApiError("Сеть недоступна", 503))}>Network error</button><button onClick={() => setError(new ApiError("Нет доступа", 403))}>Revoke</button><QueryState loading={false} error={error} keepDataOnError><ActionForm fields={[{ name: "title", label: "Название" }]} onSubmit={async () => {}} /></QueryState></>;
  }
  page = await mountWorkspace(<Probe />);
  const form = page.container.querySelector("form");
  await change(field(page.container, "title"), "Мой ввод");
  await clickButton(page.container, "Network error");
  expect(page.container.querySelector("form")).toBe(form);
  expect(field(page.container, "title").value).toBe("Мой ввод");
  await clickButton(page.container, "Revoke");
  expect(page.container.querySelector("form")).toBeNull();
});

type Candidates = Awaited<ReturnType<typeof directoryApi.candidates>>;
const candidateKey = ["contacts", "candidates"] as const;

async function meritBase(container: HTMLElement) {
  for (const [name, value] of Object.entries({ title: "Помощь", body: "Выполненная работа", assigned: "2026-10-01T13:00", deadline: "2026-10-10T13:00" })) await change(field(container, name), value);
}
it("A06: selected missing recipients keep their fields and values until explicitly deselected", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  page = await mountWorkspace(<MeritForm seasonId="season-1" initialSource="block_volunteer" initialScopeId={mock.state.blocks[0].block_id} />);
  await settle(); await settle();
  const candidates = page.client.getQueryData<Candidates>(candidateKey)!;
  const ids = candidates.slice(0, 3).map((p) => p.user_id);
  for (const id of ids.slice(0, 2)) await pick(page!.container, "users", String(id));
  // Each recipient's own values: «Одинаково для всех», ticked by default, is unticked.
  await change(field(page.container, "same_for_all"), "false");
  await meritBase(page.container);
  for (const id of ids.slice(0, 2)) { await change(field(page.container, `hours_${id}`), "7"); await change(field(page.container, `evaluation_${id}`), "0"); }
  await change(field(page.container, `evaluation_${ids[0]}`), "1");
  await change(field(page.container, `completed_${ids[0]}`), "2026-10-05T13:00");
  await act(async () => page!.client.setQueryData(candidateKey, candidates.filter((p) => p.user_id !== ids[0] && p.user_id !== ids[2])));
  await settle();
  expect(field(page.container, `hours_${ids[0]}`).value).toBe("7");
  expect(field(page.container, `evaluation_${ids[0]}`).value).toBe("1");
  expect(field(page.container, `completed_${ids[0]}`).value).toBe("2026-10-05T13:00");
  expect(page.container.textContent).toContain("нет в актуальном справочнике");
  expect(document.querySelector(`[role="option"][data-option-value="${ids[2]}"]`)).toBeNull();
  await submit(page.container.querySelector("form")!);
  expect(mock.state.merits[0].recipients.map((r) => r.user_id)).toEqual(ids.slice(0, 2));
  await act(async () => page!.client.setQueryData(candidateKey, candidates.filter((p) => p.user_id !== ids[0]))); await settle();
  await pick(page!.container, "users", String(ids[0]), false);
  expect(page.container.querySelector(`[name="hours_${ids[0]}"]`)).toBeNull();
  await submit(page.container.querySelector("form")!);
  expect(mock.state.merits[1].recipients.map((r) => r.user_id)).toEqual([ids[1]]);
});

it("A06: a newly fetched recipient gets valid empty optional fields", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  page = await mountWorkspace(<MeritForm seasonId="season-1" initialScopeId={mock.state.blocks[0].block_id} />);
  await settle(); await settle();
  const candidates = page.client.getQueryData<Candidates>(candidateKey)!;
  await act(async () => page!.client.setQueryData<Candidates>(candidateKey, [
    ...candidates, { ...candidates[0], user_id: 9999 },
  ]));
  await settle();
  await pick(page!.container, "users", "9999");
  expect(field(page.container, "completed_9999").value).toBe("");
  await meritBase(page.container);
  await change(field(page.container, "hours_9999"), "2"); await change(field(page.container, "evaluation_9999"), "0");
  await submit(page.container.querySelector("form")!);
  expect(mock.state.merits[0].recipients).toEqual([{ user_id: 9999, hours: 2, evaluation: 0, completed_at: null }]);
});

it.each([
  [6 * 1024 * 1024, "image/jpeg", true],
  [10 * 1024 * 1024 - 1, "image/png", true],
  [10 * 1024 * 1024, "image/webp", true],
  [10 * 1024 * 1024 + 1, "image/jpeg", false],
  [100, "text/html", false],
])("A07: photo size %i / %s reaches upload intent only when allowed", async (size, mime, allowed) => {
  mock = installMockTransport("organizer", { delay: 0 });
  const intent = vi.spyOn(filesApi, "intent");
  const selected = vi.fn(), busy = vi.fn();
  page = await mountWorkspace(
    <ProfileAvatarDraft value={null} onBusy={busy} onChange={selected} disabled={false} />,
    { role: "organizer" },
  );
  await waitForPage(page);
  const input = page.container.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: [new File([new Uint8Array(size)], `size-probe.${mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png"}`, { type: mime })] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true }))); await settle(); await settle();
  if (allowed) {
    expect(intent).toHaveBeenCalledWith(expect.objectContaining({ size_bytes: size, mime_type: mime, owner_kind: "avatar" }));
    expect(selected).toHaveBeenCalledWith({ file_id: expect.any(String) });
    expect(busy).toHaveBeenLastCalledWith(false);
  } else {
    expect(selected).not.toHaveBeenCalled();
    expect(intent).not.toHaveBeenCalled();
    expect(page.container.querySelector('[role="alert"]')?.textContent).toContain(size > 10 * 1024 * 1024 ? "до 10 МиБ" : "тип файла не соответствует расширению");
  }
});

it("A09: empty filtered materials explain the result and reset search and kind together", async () => {
  mock = installMockTransport("organizer", { delay: 0 });
  mock.state.materials.push({ ...mock.state.materials[0], material_id: "general-test", title: "Общий документ", kind: "general" });
  page = await mountWorkspace(<MaterialsPage />, { role: "organizer" }); await settle();
  await change(page.container.querySelector("select")!, "general");
  await change(page.container.querySelector("input")!, "НЕСУЩЕСТВУЮЩИЙ МАТЕРИАЛ");
  expect(page.container.textContent).toContain("Ничего не найдено");
  expect(page.container.querySelector("h2")).toBeNull();
  await clickButton(page.container, "Сбросить фильтры");
  expect(page.container.querySelector("select")!.value).toBe("");
  expect(page.container.querySelector("input")!.value).toBe("");
  expect(page.container.textContent).toContain("Общий документ");
  expect(page.container.textContent).toContain(mock.state.materials[0].title);
});

it("A09: an empty catalogue differs from a filtered result and an error", async () => {
  mock = installMockTransport("organizer", { delay: 0 }); mock.state.materials.length = 0;
  page = await mountWorkspace(<MaterialsPage />, { role: "organizer" }); await settle();
  expect(page.container.textContent).toContain("Гайды готовятся");
  expect(page.container.textContent).not.toContain("Ничего не найдено");
  await page.cleanup(); page = undefined; mock.restore();
  mock = installMockTransport("organizer", { delay: 0, scenario: "error" });
  page = await mountWorkspace(<MaterialsPage />, { role: "organizer" }); await settle();
  expect(page.container.querySelector('[role="alert"]')?.textContent).toContain("Сервис временно недоступен");
  expect(page.container.textContent).not.toMatch(/Гайды готовятся|Ничего не найдено/);
});

it("A09: initial loading does not claim that the catalogue is empty", async () => {
  mock = installMockTransport("organizer", { delay: 40 });
  page = await mountWorkspace(<MaterialsPage />, { role: "organizer" });
  expect(page.container.textContent).toContain("Загружаем данные");
  expect(page.container.textContent).not.toMatch(/Гайды готовятся|Ничего не найдено/);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 65)));
  expect(page.container.querySelector("h2")).not.toBeNull();
});

it("counts an applied template as a change of a form that requires one", async () => {
  // The merit editor: a template whose values equal the saved ones still changes the record.
  function TemplateForm() {
    const [template, setTemplate] = useState<string | null>(null);
    return <ActionForm fields={[{ name: "title", label: "Название", value: "Сохранённое" }]} changeRequired={["title"]} externalState={template} savedExternalState={null}
      onReplaceWithSaved={() => setTemplate(null)} beforeFields={() => <button type="button" onClick={() => setTemplate("template-1")}>Применить шаблон</button>} submitLabel="Сохранить" onSubmit={async () => undefined} />;
  }
  page = await mountWorkspace(<TemplateForm />);
  const save = () => [...page!.container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Сохранить")!;
  expect(save().disabled).toBe(true);
  await clickButton(page.container, "Применить шаблон");
  expect(save().disabled).toBe(false);
});
