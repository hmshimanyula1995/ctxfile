import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    setupFiles: ["./tests/home.setup.ts"],
    // The Windows machines of the CI stand still for up to 20 seconds at times, with everything on them.
    testTimeout: process.platform === "win32" ? 40000 : 15000,
    hookTimeout: 30000,
  },
});
