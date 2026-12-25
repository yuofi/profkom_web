import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { build } from "vite";
import config from "../vite.config";

afterEach(() => vi.unstubAllEnvs());

it("keeps unrelated VITE values and the development proxy out of browser settings", async () => {
  vi.stubEnv("VITE_APP_ID", "112233");
  vi.stubEnv("VITE_ENVIRONMENT", "production");
  vi.stubEnv("VITE_REDIRECT_URL", "https://example.test/authorize");
  vi.stubEnv("VITE_BACKEND_URL", "https://example.test/private-proxy");
  vi.stubEnv("VITE_UNRELATED_AUDIT_VALUE", "private-marker");
  const entry = fileURLToPath(new URL("../src/utils/env.ts", import.meta.url));
  // Even with Vite's default broad prefix, static accesses must not include
  // unrelated variables. The application additionally restricts the prefix.
  const result = await build({
    configFile: false,
    envFile: false,
    logLevel: "silent",
    build: { write: false, lib: { entry, formats: ["es"] } },
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  if (!("output" in bundle)) throw new Error("Expected one build without watch mode");
  const { output } = bundle;
  const js = output.filter(file => file.type === "chunk").map(file => file.code).join("");
  expect(js).toContain("https://example.test/authorize");
  expect(js).not.toContain("private-marker");
  expect(js).not.toContain("private-proxy");
  expect(config.envPrefix).not.toContain("VITE_");
});
