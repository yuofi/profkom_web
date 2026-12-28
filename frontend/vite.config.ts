import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import svgr from "vite-plugin-svgr";
import { visualizer } from "rollup-plugin-visualizer";
import { precompress, preloadFonts, smallTeamLogos } from "./scripts/buildAssets";

// tools/profkom.py gives the build and its preview the same private directory.
const checkDir = process.env.PROFKOM_CHECK_DIR;

// https://vite.dev/config/
export default defineConfig({
  envDir: checkDir,
  // Only public browser settings. Vite's local proxy reads its URL on the server.
  envPrefix: [
    "VITE_ENVIRONMENT", "VITE_APP_ID", "VITE_REDIRECT_URL", "VITE_RELEASE_SHA",
    "VITE_DEMO_MODE", "VITE_DEMO_ROLE", "VITE_ACHIEVEMENT_PILOT", "VITE_WINTER_THEME",
  ],
  plugins: [
    react(), svgr(), smallTeamLogos(), preloadFonts(), !checkDir && visualizer({ open: false }), precompress(),
    {
      name: "profkom:local-api",
      apply: "serve",
      config(config, { mode }) {
        const env = loadEnv(mode, config.envDir ?? process.cwd());
        return { server: { proxy: { "/api": process.env.VITE_BACKEND_URL ?? env.VITE_BACKEND_URL ?? "http://127.0.0.1:8000" } } };
      },
    },
  ],
  css: {
    transformer: "lightningcss",
    lightningcss: {
      cssModules: {
        pattern: "[name]_[local]_[hash]",
      },
    },
  },
  build: {
    ...(checkDir ? { outDir: `${checkDir}/dist` } : {}),
    cssMinify: "lightningcss",
    rollupOptions: {
      input: ["index.html", "training.html"],
      output: {
        // By path, so that react-dom/client and the router stay in the stable vendor chunk
        // instead of the app chunk that changes with every deploy (PF-11). Form, schema and
        // markdown libraries are loaded with the pages that use them.
        manualChunks(id) {
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler|react-router|react-router-dom)[\\/]/.test(id)) return 'react-core';
          if (/[\\/]node_modules[\\/](@tanstack[\\/][^\\/]+|axios)[\\/]/.test(id)) return 'vendor-query';
          if (/[\\/]node_modules[\\/]swiper[\\/]/.test(id)) return 'vendor-swiper';
          if (/[\\/]node_modules[\\/]@vkid[\\/]/.test(id)) return 'vendor-vk';
        },
        // A route over HTTP/1.1 waits for its files six at a time: chunks under 10 kB are
        // merged (PF-03). At 20 kB the task page loads 5 files fewer but every other page
        // takes ~80 kB of code it does not use.
        experimentalMinChunkSize: 10_000,
      }
  }
  },
  server: {
    allowedHosts: true,
  },
});
