import { useEffect, useState } from "react";
import { settingsStore } from "../../store/settings-store.js";
import { startAgentDetector, stopAgentDetector } from "../../store/app-store.js";
import { startConnectors, stopConnectors } from "../../store/connector-store.js";
import { useLiveWork } from "./use-live-work.js";

/** How long the connector error banner stays up. */
const ERROR_BANNER_MS = 5000;

/**
 * The services the TUI runs while mounted, started in this order: settings,
 * live work, the agent detector, then connectors. Returns the connector
 * start error for the banner, cleared after 5 seconds.
 */
export function useAppServices(): string | null {
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    settingsStore.getState().load();
  }, []);

  useLiveWork();

  useEffect(() => {
    startAgentDetector();
    return () => stopAgentDetector();
  }, []);

  useEffect(() => {
    startConnectors().catch((err) => {
      setErrorMessage(`Connector initialization failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    return () => {
      stopConnectors().catch(() => {});
    };
  }, []);

  // Auto-dismiss the connector error banner
  useEffect(() => {
    if (!errorMessage) return;
    const timer = setTimeout(() => setErrorMessage(null), ERROR_BANNER_MS);
    return () => clearTimeout(timer);
  }, [errorMessage]);

  return errorMessage;
}
