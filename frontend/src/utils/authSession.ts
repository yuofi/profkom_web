import type { QueryClient } from "@tanstack/react-query";
import { CanceledError } from "axios";
import { authApi } from "./api/auth.api";
import { sessionApi } from "./api/session.api";
import { normalizeApiError } from "./api/request";
import { authSessionGeneration, beginAuthTransition, confirmSessionContext } from "./api";

const notSession = (q: { queryKey: readonly unknown[] }) => q.queryKey[0] !== "session";
const SESSION_CHANNEL = "profkom-session";
let sessionChannel: BroadcastChannel | null = null;
const canBroadcast = () => typeof window !== "undefined" && typeof window.BroadcastChannel === "function";

export function watchBrowserSession(changed: () => void) {
  if (!canBroadcast()) return;
  const channel = new BroadcastChannel(SESSION_CHANNEL);
  sessionChannel = channel;
  channel.onmessage = event => { if (event.data === "changed") changed(); };
  return () => {
    if (sessionChannel === channel) sessionChannel = null;
    channel.close();
  };
}

function announceBrowserSession() {
  if (!canBroadcast()) return;
  if (sessionChannel) {
    // A BroadcastChannel does not receive messages sent by that same instance.
    sessionChannel.postMessage("changed");
    return;
  }
  const channel = new BroadcastChannel(SESSION_CHANNEL);
  channel.postMessage("changed");
  channel.close();
}

async function underAuthLock<T>(operation: () => Promise<T>): Promise<T> {
  const locks = navigator.locks;
  return locks ? locks.request("profkom-session-command", operation) : operation();
}

export async function discardPrivateData(client: QueryClient, generation: number, keepSessionRead = false) {
  // Block rendering and new requests with the old identity before awaiting a cancellation.
  client.setQueryData(["session"], null);
  await client.cancelQueries(keepSessionRead ? { predicate: notSession } : {}, { revert: false });
  if (generation !== authSessionGeneration()) return;
  client.removeQueries({ predicate: notSession });
  client.getMutationCache().clear();
}

/** Authentication can change the cookie while an anonymous session poll is in flight. */
export function completeAuthentication(client: QueryClient, signIn: () => Promise<unknown>) {
  return underAuthLock(async () => {
    const started = beginAuthTransition();
    await signIn();
    if (started !== authSessionGeneration()) throw new CanceledError("Сессия изменилась");
    const generation = beginAuthTransition();
    confirmSessionContext(null);
    clearAuthNotice();
    await discardPrivateData(client, generation);
    if (generation !== authSessionGeneration()) throw new CanceledError("Сессия изменилась");
    announceBrowserSession();
    return client.fetchQuery({ queryKey: ["session"], queryFn: async () => {
      const session = await sessionApi.get();
      if (generation !== authSessionGeneration()) throw new CanceledError("Сессия изменилась");
      confirmSessionContext(session.session_context);
      return session;
    }, staleTime: 0 });
  });
}

export async function handleRevokedSession(client: QueryClient, expectedGeneration = authSessionGeneration()) {
  if (expectedGeneration !== authSessionGeneration()) return;
  const generation = client.getQueryData(["session"]) ? beginAuthTransition() : expectedGeneration;
  confirmSessionContext(null);
  await discardPrivateData(client, generation, true);
}

export function endSession(client: QueryClient) {
  return underAuthLock(async () => {
    const started = authSessionGeneration();
    try {
      await authApi.logout();
    } catch (error) {
      // An expired session is already signed out. A network failure is not.
      if (normalizeApiError(error).status !== 401) throw error;
    }
    if (started !== authSessionGeneration()) return;
    const generation = beginAuthTransition();
    confirmSessionContext(null);
    await discardPrivateData(client, generation);
    announceBrowserSession();
  });
}

/** A note for the login page after a sign-out on purpose (PE-21): the revoked session
 *  redirects to /auth on its own, so the note waits in the tab's storage, not in the route. */
export interface AuthNotice { notice: string; email: string | null }
const AUTH_NOTICE = "profkom-auth-notice";
/** The note greets this return to the login, not a visit much later in the same tab. */
const AUTH_NOTICE_TTL_MS = 15 * 60 * 1000;
export function leaveAuthNotice(notice: AuthNotice) {
  try { sessionStorage.setItem(AUTH_NOTICE, JSON.stringify({ ...notice, at: Date.now() })); } catch { /* no storage: no note */ }
}
export function peekAuthNotice(): AuthNotice | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(AUTH_NOTICE) ?? "null") as { notice?: unknown; email?: unknown; at?: unknown } | null;
    if (typeof value?.at === "number" && Date.now() - value.at > AUTH_NOTICE_TTL_MS) { clearAuthNotice(); return null; }
    return typeof value?.notice === "string" ? { notice: value.notice, email: typeof value.email === "string" ? value.email : null } : null;
  } catch { return null; }
}
export function clearAuthNotice() {
  try { sessionStorage.removeItem(AUTH_NOTICE); } catch { /* no storage */ }
}
