import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig({
  plugins: [svelte()],
  resolve: process.env.VITEST ? { conditions: ["browser"] } : undefined,
  build: {
    outDir: "../static",
    emptyOutDir: true,
  },
  test: {
    environment: "jsdom",
    globals: false,
    exclude: ["tests/e2e/**", "node_modules/**"],
    setupFiles: ["./tests/setup.js"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.{js,svelte}"],
      reporter: ["text", "lcov"],
      thresholds: {
        lines: 100,
        statements: 100,
        functions: 100,
        branches: 100,
      },
    },
  },
});
