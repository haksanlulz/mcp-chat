// Browser gate (app standard WEB-5 to WEB-8): the BUILT page, served by the real runtime with the fixture MCP
// server, so the CSP, Trusted Types and the request guard are the ones users get. `npm run test:browser`.
import { defineConfig, devices } from "@playwright/test";

const port = 18731;
export default defineConfig({
  testDir: "./test/e2e",
  testMatch: "*.spec.ts",
  timeout: 45_000,
  workers: 1,
  outputDir: "test-results",
  reporter: [["list"]],
  use: { baseURL: `http://127.0.0.1:${port}`, trace: "retain-on-failure", screenshot: "only-on-failure" },
  webServer: {
    command: "npm run build:web && node --import tsx server/index.ts",
    url: `http://127.0.0.1:${port}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    // Playwright merges this over the shell's environment: the hosted-provider variables are emptied so the runtime
    // always picks the unreachable Ollama address and a test can never reach (or pay) a real provider.
    env: { MCP_CHAT_CONFIG: "test/fixtures/e2e.config.json", MCP_CHAT_PORT: String(port), OLLAMA_BASE_URL: "http://127.0.0.1:9", MCP_CHAT_TRACE: "0",
      OPENAI_BASE_URL: "", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" },
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
