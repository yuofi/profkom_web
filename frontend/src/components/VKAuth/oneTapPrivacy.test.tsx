// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

vi.mock("../../utils/env", () => ({
  env: { VITE_APP_ID: "123", VITE_REDIRECT_URL: "https://example.org" },
}));

it("the installed OneTap SDK sends only the clean login URL to its stats collector", async () => {
  // jsdom does not load iframe resources. Capture all SDK HTTP calls locally.
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, options: RequestInit) => {
    requests.push(String(options.body));
    return { json: async () => ({}) };
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  history.replaceState(null, "", "/auth?private_query=synthetic#private_hash");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    const { VKAuthButton } = await import("./authButton");
    act(() => root.render(<VKAuthButton />));
    await vi.advanceTimersByTimeAsync(50);
    const events = requests.flatMap((body) => {
      const payload = new URLSearchParams(body).get("events");
      return payload ? JSON.parse(payload) as { url: string }[] : [];
    });
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.url === location.origin + "/auth")).toBe(true);
    expect(requests.join("")).not.toMatch(/private_query|private_hash/);
    expect(host.querySelector("iframe")).not.toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    history.replaceState(null, "", "/");
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
