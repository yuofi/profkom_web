import { useQuery } from "@tanstack/react-query";
import type { ScopeRef, TaskQueue } from "../../utils/api/contract";
import { canRetainData } from "../../utils/api/request";
import { membershipApi } from "../../utils/api/membership.api";
import { eventsApi } from "../../utils/api/events.api";
import { getTaskCreateRoute } from "../../utils/routes";
import { can } from "../../utils/session";
import { queueCreationNotice, queueTakesTasks } from "./queuePlace";
import type { TrackerLocation } from "./useTrackerLocation";

type Filters = TrackerLocation["read"]["filters"];

// Event and chair filters are valid for browsing but do not preselect a team for creation.
function creationScope({ scope_kind, scope_id }: Filters, queue?: TaskQueue): ScopeRef | undefined {
  if (queue?.scope) return queue.scope;
  if (!scope_id || (scope_kind !== "block" && scope_kind !== "subevent")) return undefined;
  return { kind: scope_kind, id: scope_id };
}

// Disabled queries can still have cached data for an old selection. Never use a refused read.
function available<T>(enabled: boolean, query: { data?: T; error: unknown }) {
  if (!enabled || (query.error && !canRetainData(query.error))) return undefined;
  return query.data;
}

function useTeamAccess(kind: string, id: string) {
  const eventId = kind === "event" ? id : "";
  const subeventId = kind === "subevent" ? id : "";
  const blockId = kind === "block" ? id : "";
  const scopedEvent = useQuery({
    queryKey: ["events", eventId],
    enabled: !!eventId,
    queryFn: () => eventsApi.get(eventId, { include_deputies: true }),
  });
  const scopedSubevent = useQuery({
    queryKey: ["events", "subevent", subeventId],
    enabled: !!subeventId,
    queryFn: () => eventsApi.subevent(subeventId, { include_deputies: true }),
  });
  const scopedBlock = useQuery({
    queryKey: ["tasks", "list-create-capability", "block", blockId],
    enabled: !!blockId,
    queryFn: async () => can(await membershipApi.block(blockId), "create_task"),
  });
  const event = available(!!eventId, scopedEvent);
  const subevent = available(!!subeventId, scopedSubevent);
  return {
    eventNavigation: subevent ?? event,
    canCreateInScope: can(subevent, "create_task") || available(!!blockId, scopedBlock) === true,
  };
}

export function useTrackerCreation(
  filters: Filters,
  canCreateInCatalog: boolean,
  queue?: TaskQueue,
) {
  const { eventNavigation, canCreateInScope } = useTeamAccess(
    queue ? "" : filters.scope_kind,
    filters.scope_id,
  );
  const permitted = queue ? can(queue, "create_task")
    : !can(eventNavigation, "event_read_only") && (canCreateInScope || canCreateInCatalog);
  if (!permitted) return { eventNavigation, createRoute: null, refusal: null };
  if (queue && !queueTakesTasks(queue)) {
    return { eventNavigation, createRoute: null, refusal: queueCreationNotice(queue) };
  }
  const createRoute = getTaskCreateRoute({
    queueId: queue?.queue_id,
    scope: creationScope(filters, queue),
  });
  return { eventNavigation, createRoute, refusal: null };
}
