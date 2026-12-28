import Cookies from "js-cookie";
import { authApi } from "./legacyAuth";
import { sessionApi } from "../utils/api/session.api";
import { membershipApi } from "../utils/api/membership.api";
import { seasonsApi } from "../utils/api/seasons.api";
import { eventsApi } from "../utils/api/events.api";
import { tasksApi } from "../utils/api/tasks.api";
import { reportsApi } from "../utils/api/reports.api";
import { richText } from "../utils/api/contract";
import axios from "axios";

/** Import historical synthetic data only through the nonce-gated disposable harness. */
export async function liveLegacyGuide(data: { title: string; text: string; owner_block?: string; description?: string }) {
  const origin = process.env.PROFKOM_TEST_API_ORIGIN, nonce = process.env.PROFKOM_TEST_API_NONCE;
  if (!origin || !nonce) throw Error("A disposable integration API is required for historical fixtures");
  return (await axios.post<{ guide_id: number; material_id: string; revision: number }>(new URL("/_test/legacy-guides", origin).href, data, { headers: { "X-Profkom-Test-Nonce": nonce } })).data;
}

export const livePassword = "Synthetic-Local-2026";
export async function liveLogin(email = "chair@example.com") {
  const response = await authApi.login({ email, password: livePassword });
  Cookies.set("access_token", response.data.access_token);
  return sessionApi.get();
}
export async function liveParticipant(label: string) {
  const email = `integration-${label}-${crypto.randomUUID()}@example.com`;
  const response = await authApi.register({ email, password: livePassword,
    surname: "Тестовый", name: label, patronymic: "", no_patronymic: true, group_number: 301, tg: "@profkom_test",
    phone: "+79990000000", vk: "https://vk.com/id123", gender: "male" as const, funding: "budget", residence: "Тест" });
  Cookies.set("access_token", response.data.access_token);
  const pending = await sessionApi.get();
  const application = await membershipApi.registration();
  await liveLogin();
  await membershipApi.registrationCommand(pending.user_id, "approve", { expected_revision: application.revision });
  return { user_id: pending.user_id, email };
}

/** Finish disposable data through authorized commands; public task status never substitutes private accounting. */
// liveCloseSeasons publishes a final report for every event and subevent the earlier files
// left open, one after another. That grows with the suite and with the file order Vitest
// picks from its last results, so the tests calling it get more than the default 30 s.
export const CLOSES_SEASONS_TIMEOUT = 120_000;
export async function liveCloseSeasons() {
  const chair = await liveLogin();
  for (const season of (await seasonsApi.list()).items.sort((a, b) => a.sequence_number - b.sequence_number)) {
    if (season.state === "closed") continue;
    // Previous scenarios may leave manually frozen teams. Reopen through the public
    // API before assigning report editors or settling the synthetic assignments.
    const events = (await eventsApi.list({ season_id: season.season_id })).items;
    for (const [index, event] of events.entries()) {
      if (event.is_closed) {
        events[index] = await eventsApi.setClosed(event.event_id, false, { expected_revision: event.revision });
      }
    }
    for (const task of (await tasksApi.list({ season_id: season.season_id, mine: false })).items) {
      if (task.scope.kind === "queue" || !task.capabilities.includes("view_assessment_inputs")) continue;
      for (const assignment of task.assignments) {
        const inputs = await tasksApi.assessment(assignment.assignment_id);
        if (!inputs.workflow_status || typeof inputs.workflow_revision !== "number") throw Error("Disposable scoped assignment has no private workflow version");
        if (!["accepted", "cancelled", "not_completed"].includes(inputs.workflow_status))
          await tasksApi.command(assignment.assignment_id, "cancel", { expected_revision: inputs.workflow_revision, reason: "Finish disposable private accounting fixture" });
      }
    }
    for (const event of events) {
      await eventsApi.leaders("events", event.event_id, [chair.user_id], { expected_revision: event.revision });
      const owners: { owner_kind: "event" | "subevent"; owner_id: string }[] = [{ owner_kind: "event", owner_id: event.event_id }];
      for (const sub of (await eventsApi.subevents(event.event_id)).items) {
        await eventsApi.leaders("subevents", sub.subevent_id, [chair.user_id], { expected_revision: sub.revision });
        owners.push({ owner_kind: "subevent", owner_id: sub.subevent_id });
      }
      for (const owner of owners) {
        let final = (await reportsApi.list(owner)).items.find(r => r.kind === "final");
        final ??= await reportsApi.create({ ...owner, kind: "final", title: "Итог тестового экземпляра", content: richText("Test completion"), file_ids: [] });
        if (final.state !== "published") await reportsApi.publish(final.report_id, { expected_revision: final.revision });
      }
    }
    let current = (await seasonsApi.list()).items.find(s => s.season_id === season.season_id)!;
    if (current.state === "planned") {
      const response = await seasonsApi.command(current.season_id, "open", { expected_revision: current.revision });
      current = "season" in response ? response.season : response;
    }
    if (current.state === "open") {
      const response = await seasonsApi.command(current.season_id, "begin-summary", { expected_revision: current.revision });
      current = "season" in response ? response.season : response;
    }
    await seasonsApi.command(current.season_id, "close", { expected_revision: current.revision });
  }
}
