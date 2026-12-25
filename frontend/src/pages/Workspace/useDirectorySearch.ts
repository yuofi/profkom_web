import type { Gender } from "../../utils/api/types";
import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { directoryApi } from "../../utils/api/directory.api";

function waitForTyping(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, 250);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

/** Neither browser history nor the query key should contain a phone number or email. */
export function useDirectorySearch(ready: boolean) {
  const instance = useId();
  const [{ search, funding, gender, revision }, setFilters] = useState({ search: "", funding: "", gender: "" as Gender | "", revision: 0 });
  const q = search.trim();
  const active = Boolean(q || funding || gender);
  const query = useQuery({
    queryKey: ["contacts", "filter", instance, revision],
    enabled: ready && active,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      if (q) await waitForTyping(signal);
      return directoryApi.search({
        ...(q && { q }),
        ...(gender && { gender }),
        ...(funding && { budget: funding === "budget" }),
      }, signal);
    },
  });
  return {
    active, query, search, funding, gender,
    setGender: (gender: Gender | "") => setFilters(prev => ({ ...prev, gender, revision: prev.revision + 1 })),
    setSearch: (search: string) => setFilters(prev => ({ ...prev, search, revision: prev.revision + 1 })),
    setFunding: (funding: string) => setFilters(prev => ({ ...prev, funding, revision: prev.revision + 1 })),
  };
}
