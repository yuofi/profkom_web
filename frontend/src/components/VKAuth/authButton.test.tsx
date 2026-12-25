// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareLoginAddress } from "../../utils/loginAddress";
import { returnPath } from "../../utils/returnPath";

type Handler = (payload: unknown) => void;
const sdk = vi.hoisted(() => ({
  widgets: [] as { handlers: Record<string, Handler>; close: () => void }[],
  exchange: vi.fn(),
  init: vi.fn(() => window.location.href),
}));
vi.mock("../../utils/env", () => ({ env: { VITE_APP_ID: "123", VITE_REDIRECT_URL: "https://example.org/auth" } }));
vi.mock("@vkid/sdk", () => {
  class OneTap {
    handlers: Record<string, Handler> = {};
    close = vi.fn();
    constructor() { sdk.widgets.push(this); }
    render() { return this; }
    on(event: string, handler: Handler) { this.handlers[event] = handler; return this; }
  }
  return {
    Config: { init: sdk.init }, OneTap, Auth: { exchangeCode: sdk.exchange },
    ConfigResponseMode: { Callback: "callback" }, ConfigSource: { LOWCODE: "lowcode" }, Scheme: { DARK: "dark" },
    OneTapSkin: { Primary: "primary" }, WidgetEvents: { ERROR: "error" }, OneTapInternalEvents: { LOGIN_SUCCESS: "login_success" },
  };
});
import { VKAuthButton } from "./authButton";

const host = document.createElement("div");
let root: ReturnType<typeof createRoot> | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  sdk.widgets.length = 0;
  sdk.exchange.mockReset();
  sdk.init.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

it.each(["/", "/auth", "/auth/", "/AUTH"])("cleans %s before the router records it", (path) => {
  const state = { idx: 2, usr: { from: "/tasks/abc?tab=comments#note" }, key: "synthetic" };
  history.replaceState(state, "", path + "?code=unused&other=private#token=hidden");
  const length = history.length;
  prepareLoginAddress();
  expect(location.href).toBe(location.origin + path);
  expect(history.state).toEqual(state);
  expect(history.length).toBe(length);
  expect(returnPath("/?code=unused#fragment")).toBe("/");
});

it("preserves protected deep links", () => {
  const link = "/tasks/abc?tab=comments#note";
  history.replaceState(null, "", link);
  prepareLoginAddress();
  expect(location.href).toBe(location.origin + link);
  expect(returnPath(link)).toBe(link);
});

it("cleans an SPA arrival before VK analytics and exchanges only the SDK event", async () => {
  const state = { usr: { from: "/tasks/abc?tab=comments#note" } };
  history.replaceState(state, "", "/auth?code=unused&device_id=unused#access_token=hidden");
  const success = vi.fn();
  root = createRoot(host);
  act(() => root!.render(<VKAuthButton onSuccess={success} />));
  expect(sdk.init).toHaveReturnedWith(location.origin + "/auth");
  expect(sdk.init).toHaveBeenCalledWith(expect.objectContaining({
    responseMode: "callback", redirectUrl: "https://example.org/auth",
  }));
  expect(history.state).toEqual(state);
  expect(sdk.exchange).not.toHaveBeenCalled();
  const tokens = { access_token: "synthetic", id_token: "synthetic-id" };
  sdk.exchange.mockResolvedValue(tokens);
  await act(async () => sdk.widgets[0].handlers.login_success({ code: "callback", device_id: "device" }));
  expect(sdk.exchange).toHaveBeenCalledWith("callback", "device");
  expect(success).toHaveBeenCalledWith(tokens);
});

it("does not initialize telemetry if the browser refuses cleanup", () => {
  history.replaceState(null, "", "/auth#private");
  vi.spyOn(history, "replaceState").mockImplementation(() => { throw new DOMException(); });
  const failed = vi.fn();
  root = createRoot(host);
  act(() => root!.render(<VKAuthButton onError={failed} />));
  expect(sdk.init).not.toHaveBeenCalled();
  expect(sdk.widgets).toHaveLength(0);
  expect(failed).toHaveBeenCalledOnce();
});

it("the login page: one widget for all renders, and nothing from it once the password form replaced it", async () => {
  // On test.profcom-cmc.online VK ID failed to load and reported it after the password
  // login had answered 403: «Не удалось войти через VK» replaced «Вход недоступен».
  const first = vi.fn(), latest = vi.fn();
  root = createRoot(host);
  act(() => root!.render(<VKAuthButton onError={first} />));
  act(() => root!.render(<VKAuthButton onError={latest} />));
  expect(sdk.widgets).toHaveLength(1);
  const [widget] = sdk.widgets;
  act(() => widget.handlers.error({ code: 0 }));
  expect(first).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledTimes(1);

  let exchanged!: (data: unknown) => void;
  sdk.exchange.mockReturnValue(new Promise((resolve) => { exchanged = resolve; }));
  const success = vi.fn();
  act(() => root!.render(<VKAuthButton onError={latest} onSuccess={success} />));
  act(() => widget.handlers.login_success({ code: "code", device_id: "device" }));
  act(() => root!.unmount());
  root = undefined;
  expect(widget.close).toHaveBeenCalledTimes(1);
  widget.handlers.error({ code: 0 });
  await act(async () => exchanged({ access_token: "synthetic" }));
  expect(latest).toHaveBeenCalledTimes(1);
  expect(success).not.toHaveBeenCalled();
});
