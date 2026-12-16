import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Isolate every test file from the developer's environment (see the file).
    setupFiles: ["./vitest.setup.ts"],
    // Many suites drive real git, child processes, sockets and PTYs. On a busy
    // machine (several agents running test suites at once) the 5 s / 10 s
    // defaults fail healthy tests; a real hang still fails, just later.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
