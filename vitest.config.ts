import { defineConfig } from "vitest/config";

// "source" makes workspace packages (@synclinejs/core...) resolve to their src/
// in tests, so you don't need to build them first.
const conditions = ["source"];

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions } },
  test: {
    projects: [
      { extends: true, test: { name: "core", include: ["packages/core/src/**/*.test.ts"] } },
      { extends: true, test: { name: "client", include: ["packages/client/src/**/*.test.ts"] } },
      { extends: true, test: { name: "server", include: ["packages/server/src/**/*.test.ts"] } },
      { extends: true, test: { name: "e2e", include: ["tests/e2e/**/*.test.ts"] } },
    ],
  },
});
