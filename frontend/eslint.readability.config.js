import { defineConfig } from "eslint/config";
import base from "./eslint.config.js";

// Keep existing checks active when reviewing a file for readability.
export default defineConfig([
  ...base,
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/**/{mocks,test,tests}/**", "src/**/*.{test,spec}.{ts,tsx}", "src/**/*.d.ts"],
    rules: {
      complexity: ["warn", { max: 15, variant: "classic" }],
      "max-depth": ["warn", 4],
    },
  },
]);
