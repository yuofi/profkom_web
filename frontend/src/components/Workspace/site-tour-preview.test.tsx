// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtures } from "../../mocks/fixtures";
import type { Block, Event, Session, Subevent } from "../../utils/api/contract";
import { eventsApi } from "../../utils/api/events.api";
import { membershipApi } from "../../utils/api/membership.api";
import { buildSiteTourPreview, SITE_TOUR_PREVIEW_ROLES, useSiteTourPreview, type SiteTourPreviewRole } from "./siteTourPreview";

const demo = createFixtures("chair");
const root: Session = { ...demo.session, service_account: true, session_context: "root-auth-context",
  capabilities: ["view_bot_console", "override_roster"], access_revision: "root-access" };
const block: Block = { ...demo.blocks[0], is_hr: false, block_id: "active-block", archived_at: null,
  capabilities: ["edit_block", "view_tasks", "create_task", "rename_block", "manage_chat", "override_roster"],
  master: { ...demo.blocks[0].master!, capabilities: ["manage_deputies"] } };
const hrBlock: Block = { ...block, is_hr: true, block_id: "hr-block" };
const event: Event = { ...demo.events[0], is_closed: false,
  capabilities: ["edit_event", "create_subevent", "create_task", "create_head_merit", "manage_chat", "manage_leaders"] };
const subevent: Subevent = { ...demo.subevents[0], event_id: event.event_id, working_access: true,
  capabilities: ["view_tasks", "create_task", "edit_subevent", "view_meeting",
    "view_assessment_inputs", "create_volunteer_merit", "manage_organizers"] };
const examples = {
  blocks: [{ ...block, block_id: "archived-block", archived_at: "2026-02-01T00:00:00Z" }, hrBlock, block],
  event,
  subevent: { event, team: subevent },
};

afterEach(() => vi.restoreAllMocks());

describe("root's guide-only role preview", () => {
  it("keeps all preview roles distinct and leaves an ordinary or default root session intact", () => {
    const roles = SITE_TOUR_PREVIEW_ROLES.map(item => item.value);
    expect(new Set(roles).size).toBe(roles.length);
    const ordinary = { ...root, service_account: false };
    expect(buildSiteTourPreview(ordinary, "chair", examples)).toEqual({ session: ordinary, context: {} });
    expect(buildSiteTourPreview(root, "root", examples)).toEqual({ session: root, context: {} });
    for (const role of roles.filter(role => role !== "root")) {
      const { session } = buildSiteTourPreview(root, role, examples);
      expect(session.service_account).toBe(false);
      expect(session.session_context).toBeUndefined();
      expect(session.access_revision).toBeUndefined();
      expect(session.capabilities).not.toContain("view_bot_console");
      expect(session.capabilities).not.toContain("override_roster");
    }
    expect(root.session_context).toBe("root-auth-context");
    expect(root.capabilities).toEqual(["view_bot_console", "override_roster"]);
  });

  it("uses active examples and preserves master/deputy differences", () => {
    const master = buildSiteTourPreview(root, "master", examples);
    const deputy = buildSiteTourPreview(root, "deputy_master", examples);
    expect(master.session.assignments).toMatchObject([{ role: "master", scope_id: block.block_id }]);
    expect(master.context.teams).toMatchObject([{ kind: "block", team: { master: { capabilities: ["manage_deputies"] },
      capabilities: ["edit_block", "view_tasks", "create_task", "manage_chat"] } }]);
    expect(deputy.context.teams).toMatchObject([{ kind: "block", team: { master: { capabilities: [] },
      capabilities: ["edit_block", "view_tasks", "create_task"] } }]);
    expect(deputy.context.participation?.blocks[0].roles).toEqual(["deputy_master"]);
    expect(block.capabilities).toContain("override_roster");
    expect(block.master?.capabilities).toEqual(["manage_deputies"]);
    expect(buildSiteTourPreview(root, "hr_master", examples).session.assignments)
      .toMatchObject([{ role: "master", scope_id: hrBlock.block_id }]);
    const head = buildSiteTourPreview(root, "deputy_event_leader", examples);
    expect(head.session.assignments).toMatchObject([{ role: "deputy_event_leader", scope_id: event.event_id,
      capabilities: ["view_merits", "create_head_merit"] }]);
    expect(head.context.teams?.[0].team.capabilities).not.toContain("manage_chat");
    expect(head.context.teams?.[0].team.capabilities).not.toContain("manage_leaders");
  });

  it("does not turn organizers and curators into leaders or add ungranted actions", () => {
    const organizer = buildSiteTourPreview(root, "organizer", examples);
    expect(organizer.session.assignments).toEqual([]);
    expect(organizer.context.participation?.events[0]).toMatchObject({ event_id: event.event_id, roles: ["organizer"] });
    expect(organizer.context.teams?.[0].team.capabilities).toEqual(["view_tasks", "create_task", "view_meeting"]);
    const curator = buildSiteTourPreview(root, "subevent_hr", examples);
    expect(curator.session.assignments).toMatchObject([{ role: "subevent_hr", scope_id: subevent.subevent_id,
      capabilities: ["view_merits"] }]);
    expect(curator.context.participation?.events[0].roles).toEqual(["subevent_hr"]);
    expect(curator.context.teams?.[0].team.capabilities).toEqual(["view_tasks", "create_task", "view_assessment_inputs"]);
    const lead = buildSiteTourPreview(root, "subevent_leader", examples);
    expect(lead.context.teams?.[0].team.capabilities).not.toContain("create_volunteer_merit");
    const blockCurator = buildSiteTourPreview(root, "block_hr", examples);
    expect(blockCurator.session.assignments).toMatchObject([{ role: "block_hr", scope_id: block.block_id,
      capabilities: ["view_merits"] }]);
    expect(blockCurator.context.participation?.blocks).toEqual([]);
    expect(blockCurator.context.teams?.[0].team.capabilities).toContain("create_task");
  });

  it("keeps administrative capabilities distinct without requiring teams", () => {
    const chair = buildSiteTourPreview(root, "chair").session;
    const deputy = buildSiteTourPreview(root, "chair_deputy").session;
    expect(deputy.assignments).toMatchObject([{ role: "deputy_chair", scope_kind: "global", scope_id: null }]);
    expect(deputy.capabilities).toContain("review_registrations");
    expect(deputy.capabilities).not.toContain("open_season");
    expect(chair.capabilities).toContain("open_season");
    expect(chair.capabilities).toContain("transfer_chair");
    const hr = buildSiteTourPreview(root, "hr_master");
    expect(hr.session.capabilities).toContain("view_block_requests");
    expect(hr.session.capabilities).not.toContain("review_registrations");
    expect(hr.context.teams).toEqual([]);
    expect(buildSiteTourPreview(root, "pgas_admin").session.capabilities).toEqual(["manage_pgas"]);
  });

  it("loads only the example catalogues needed by root's enabled selection", async () => {
    const blocks = vi.spyOn(membershipApi, "blocks").mockResolvedValue([block]);
    const unreadable = { ...event, event_id: "event-no-longer-readable" };
    const otherEvent = { ...event, event_id: "event-without-subevents" };
    const list = vi.spyOn(eventsApi, "list").mockResolvedValue({
      items: [{ ...event, event_id: "closed-event", is_closed: true }, unreadable, otherEvent, event,
        { ...event, event_id: "unused-event" }],
      next_cursor: null,
    });
    const children = vi.spyOn(eventsApi, "subevents").mockImplementation(async id => {
      if (id === unreadable.event_id) throw new Error("Cannot read this event");
      return { items: id === event.event_id ? [subevent] : [], next_cursor: null };
    });
    const client = new QueryClient();
    const ordinary = { ...root, service_account: false };
    const { result, rerender, unmount } = renderHook(
      ({ session, role, enabled }: { session: Session; role: SiteTourPreviewRole; enabled: boolean }) =>
        useSiteTourPreview(session, enabled, role),
      { initialProps: { session: ordinary, role: "organizer", enabled: true },
        wrapper: ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider> },
    );
    try {
      expect(result.current.session).toBe(ordinary);
      rerender({ session: root, role: "master", enabled: false });
      expect(result.current.session).toBe(root);
      rerender({ session: root, role: "pgas_admin", enabled: true });
      expect(result.current.session.capabilities).toEqual(["manage_pgas"]);
      expect(blocks).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
      expect(children).not.toHaveBeenCalled();

      rerender({ session: root, role: "master", enabled: true });
      await waitFor(() => expect(result.current.context.teams?.[0].kind).toBe("block"));
      expect(blocks).toHaveBeenCalledOnce();
      expect(list).not.toHaveBeenCalled();
      rerender({ session: root, role: "organizer", enabled: true });
      await waitFor(() => expect(result.current.context.teams).toMatchObject([{ kind: "subevent",
        team: { subevent_id: subevent.subevent_id } }]));
      expect(list).toHaveBeenCalledOnce();
      expect(children.mock.calls).toEqual([[unreadable.event_id], [otherEvent.event_id], [event.event_id]]);

      rerender({ session: ordinary, role: "organizer", enabled: true });
      expect(result.current).toEqual({ session: ordinary, context: {}, loading: false });
      expect(list).toHaveBeenCalledOnce();
      expect(children).toHaveBeenCalledTimes(3);
    } finally {
      unmount();
      client.clear();
    }
  });
});
