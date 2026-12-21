import { defineConfig, devices } from "@playwright/test";

const IS_PROD = process.env.E2E_TARGET === "prod";
const PORT = Number(process.env.E2E_PORT ?? "18112");
const LOCAL_URL = `http://127.0.0.1:${PORT}`;
const PROD_URL = process.env.E2E_BASE_URL ?? "https://z.hara.center";

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 30_000,
  fullyParallel: true,
  retries: IS_PROD ? 1 : 0,
  reporter: "list",
  webServer: IS_PROD
    ? undefined
    : {
        command: `npx vite --host 127.0.0.1 --port ${PORT} --strictPort`,
        url: LOCAL_URL,
        timeout: 60_000,
        reuseExistingServer: false,
      },
  use: {
    baseURL: IS_PROD ? PROD_URL : LOCAL_URL,
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "desktop-chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
