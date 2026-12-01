import { useEffect } from "react";
import { CanceledError } from "axios";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { authApi } from "./api/auth.api";
import { sessionApi } from "./api/session.api";
import { UserContext } from "./me";
import { SessionContext, isActiveSession, isWorkingSession, accessFingerprint, sessionIdentity } from "./session";
import type { Session } from "./api/contract";
import { forgetOwnChanges } from "../components/Workspace/ownRevisions";
import { discardPrivateData, handleRevokedSession, watchBrowserSession } from "./authSession";
import { normalizeApiError } from "./api/request";
import { authSessionGeneration, beginAuthTransition, confirmSessionContext, onAccessChange } from "./api";
import { retryTransient } from "./api/invalidation";

const notSession = (q: { queryKey: readonly unknown[] }) => q.queryKey[0] !== "session";

export const UserProvider = ({ children }: { children: React.ReactNode }) => {
  const client = useQueryClient();
  const sessionQuery = useQuery({
    queryKey: ["session"],
    queryFn: async () => {
      const generation = authSessionGeneration();
      const previous = client.getQueryData<Session>(["session"]);
      let next: Session;
      try {
        next = await sessionApi.get();
      } catch (error) {
        const refusal = normalizeApiError(error);
        if ((refusal.status === 401 || refusal.status === 403) && generation === authSessionGeneration()) {
          forgetOwnChanges(client);
          await handleRevokedSession(client, generation);
        }
        throw error;
      }
      if (generation !== authSessionGeneration()) throw new CanceledError("Сессия изменилась");
      if (previous && previous.session_context !== next.session_context) {
        forgetOwnChanges(client);
        const changed = beginAuthTransition();
        confirmSessionContext(null);
        await discardPrivateData(client, changed, true);
        if (changed !== authSessionGeneration()) throw new CanceledError("Сессия изменилась");
      } else if (previous && sessionIdentity(previous) !== sessionIdentity(next)) {
        // Another account or account state: nothing of the previous one stays.
        forgetOwnChanges(client);
        await client.cancelQueries({ predicate: notSession });
        if (generation !== authSessionGeneration()) throw new CanceledError("Сессия изменилась");
        client.removeQueries({ predicate: notSession });
      } else if (previous && accessFingerprint(previous) !== accessFingerprint(next)) {
        // Other rights of the same account (A-FE-1): data no page shows is dropped, open
        // pages reread theirs and keep their input. A reread refused with 403/404 drops
        // its data (dropRefusedData), so nothing closed stays on screen.
        // A closed filter can retain a disabled observer. Those inactive
        // catalogues must be evicted too, before they can be opened again.
        client.removeQueries({ predicate: (q) => notSession(q) && !q.isActive() });
        void client.invalidateQueries({ predicate: notSession, refetchType: "active" });
      }
      confirmSessionContext(next.session_context);
      return next;
    },
    // One failed poll (a restart, a 502) is tried again; the page stays meanwhile (GL-02).
    retry: retryTransient,
    refetchOnWindowFocus: "always",
    refetchInterval: 60_000,
  });
  useEffect(() => {
    let replacing: Promise<void> | undefined;
    const reread = () => client.invalidateQueries({ queryKey: ["session"] }, { cancelRefetch: false });
    const reset = () => {
      if (replacing) return;
      const generation = beginAuthTransition();
      confirmSessionContext(null);
      forgetOwnChanges(client);
      replacing = discardPrivateData(client, generation)
        .then(async () => {
          if (generation === authSessionGeneration()) await reread();
        })
        .finally(() => { replacing = undefined; });
    };
    const unlisten = onAccessChange(changed => { if (changed) reset(); else void reread(); });
    const unwatch = watchBrowserSession(reset);
    return () => { unlisten(); unwatch?.(); };
  }, [client]);
  // A temporary password or an overdue VK link opens nothing but its own step (АВ-52, BOT_API.md).
  const active = isWorkingSession(sessionQuery.data);
  const profile = useQuery({
    queryKey: ["currentUser", sessionQuery.data?.user_id, sessionQuery.data?.session_context],
    queryFn: authApi.getMe,
    enabled: active,
    retry: false,
  });
  return (
    <SessionContext.Provider
      value={{
        session: sessionQuery.data ?? null,
        // Authorization depends on the confirmed session. Its private profile is
        // independent page data, so it must not serialize every workspace read.
        loading: sessionQuery.isLoading,
        error: sessionQuery.error,
        // Only the own profile pages wait for it; its failure must not close the others.
        profileError: profile.error,
        refresh: () => {
          void sessionQuery.refetch().then(({ data, error }) => {
            if (!error && isActiveSession(data))
              return client.invalidateQueries({ queryKey: ["currentUser", data?.user_id, data?.session_context] });
          });
        },
      }}
    >
      <UserContext.Provider
        key={sessionIdentity(sessionQuery.data)}
        value={active ? (profile.data?.data ?? null) : null}
      >
        {children}
      </UserContext.Provider>
    </SessionContext.Provider>
  );
};
