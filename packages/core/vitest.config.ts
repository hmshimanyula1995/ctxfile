import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    setupFiles: ["./tests/home.setup.ts"],
    // Some machines of the CI are five times as slow as others, or stand still for up to 20 seconds with everything on them.
    testTimeout: 40000,
    hookTimeout: 30000,
  },
});
