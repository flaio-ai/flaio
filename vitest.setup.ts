// ---------------------------------------------------------------------------
// Runs in every test worker before each test file loads (vitest setupFiles).
//
// The suite must not depend on, or touch, the machine it runs on. Developers
// run it from inside Flaio and Claude Code, whose shells export FLAIO_* and
// CLAUDE_* variables (FLAIO_HOOK_SOCKET is the live Flaio's hook socket), and
// many modules resolve ~/.config/flaio from os.homedir() at import time. So:
//   - variables inherited from Flaio, Claude Code, git hooks and the relay
//     endpoints are removed;
//   - HOME is a fresh empty dir per test file (no real config, ~/.gitconfig,
//     ~/.claude), with a minimal git identity so commits work everywhere;
//   - telemetry and crash reports are off, so no test reaches PostHog/Sentry.
// Tests that need any of these set them explicitly, as before.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

const INHERITED_PREFIXES = ["FLAIO_", "CODE_RELAY_", "CLAUDE", "OPENCODE_", "GIT_"];
const INHERITED_NAMES = ["RELAY_URL", "AUTH_URL", "CLI_TOKEN_URL", "XDG_CONFIG_HOME", "GITHUB_TOKEN", "GH_TOKEN"];

for (const key of Object.keys(process.env)) {
  if (INHERITED_NAMES.includes(key) || INHERITED_PREFIXES.some((p) => key.startsWith(p))) {
    delete process.env[key];
  }
}

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flaio-test-home-")));
fs.writeFileSync(path.join(home, ".gitconfig"), "[user]\n\tname = Flaio Test\n\temail = test@example.com\n");
process.env.HOME = home;
process.env.FLAIO_TELEMETRY = "off";
process.env.FLAIO_CRASH_REPORTS = "off";

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});
