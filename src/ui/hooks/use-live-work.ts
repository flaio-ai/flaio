import { useEffect } from "react";
import { startLocalLiveTracking, startTeam, stopTeam } from "../../relay/team/index.js";

/** Live work while the TUI runs: your sessions' attention and plan, and the workspace stream. */
export function useLiveWork(): void {
  useEffect(() => startLocalLiveTracking(), []);
  useEffect(() => {
    startTeam();
    return () => stopTeam();
  }, []);
}
