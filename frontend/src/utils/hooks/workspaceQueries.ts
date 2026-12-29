import { useQuery } from "@tanstack/react-query";
import { directoryApi } from "../api/directory.api";
import { membershipApi } from "../api/membership.api";
import { seasonsApi } from "../api/seasons.api";
import { sessionApi } from "../api/session.api";
import { taskQueuesApi } from "../api/taskQueues.api";
import { keys } from "../api/queryKeys";

// Keep observer settings at the call site: permission gates and mount behavior differ.
interface QuerySettings {
  enabled?: boolean;
  refetchOnMount?: boolean;
}

export function useSeasons(settings: QuerySettings = {}) {
  return useQuery({ queryKey: keys.seasons, queryFn: seasonsApi.list, ...settings });
}

export function useContacts(settings: QuerySettings = {}) {
  return useQuery({ queryKey: keys.contacts, queryFn: directoryApi.contacts, ...settings });
}

export function usePersonList(includeNonMembers: boolean, settings: QuerySettings = {}) {
  return useQuery({
    queryKey: includeNonMembers ? [...keys.contacts, "candidates"] : keys.contacts,
    queryFn: includeNonMembers ? directoryApi.candidates : directoryApi.contacts,
    ...settings,
  });
}

export function useCandidates(settings: QuerySettings = {}) {
  return usePersonList(true, settings);
}

export function useWorkspaceBlocks(settings: QuerySettings = {}) {
  return useQuery({ queryKey: keys.blocks, queryFn: membershipApi.blocks, ...settings });
}

export function useQueueCatalog(settings: QuerySettings = {}) {
  return useQuery({ queryKey: keys.queueCatalog, queryFn: taskQueuesApi.catalog, ...settings });
}

export function useLeadership(settings: QuerySettings = {}) {
  return useQuery({ queryKey: keys.leadership, queryFn: sessionApi.leadership, ...settings });
}
