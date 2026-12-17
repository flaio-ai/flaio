// Showing the endpoint warnings (relay/endpoints.ts): on stderr for one-shot
// commands, in the TUI status bar for the app.

import { settingsStore } from "../store/settings-store.js";
import { showNotice } from "../store/notice-store.js";
import { endpointWarnings } from "./endpoints.js";

const TUI_NOTICE_MS = 30_000;

/** Warnings for endpoints that are not Flaio's defaults, for this process's env and config. */
export function currentEndpointWarnings(): string[] {
  if (!settingsStore.getState().loaded) settingsStore.getState().load();
  return endpointWarnings(settingsStore.getState().config.relay, process.env);
}

/** Print each endpoint warning on stderr. */
export function printEndpointWarnings(): void {
  currentEndpointWarnings().forEach((w) => process.stderr.write(`Warning: ${w}\n`));
}

/** Show the endpoint warnings in the TUI status bar. */
export function showEndpointNotice(): void {
  const warnings = currentEndpointWarnings();
  if (warnings.length > 0) showNotice(`Warning: ${warnings.join(" · ")}`, TUI_NOTICE_MS);
}
