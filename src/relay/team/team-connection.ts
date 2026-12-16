// ---------------------------------------------------------------------------
// Connection pieces of the Team view client: its dependencies, opening the
// socket, and the reconnect timer with exponential backoff (edge state: the
// timer and the attempt count belong to this class alone).
// ---------------------------------------------------------------------------

import WebSocket from "ws";
import { errorMessage, reconnectDelay } from "./team-messages.js";

export interface TeamWorkspace {
  id: string;
  name: string;
}

export interface TeamClientDeps {
  relayUrl: () => string;
  /** A usable access token (renewed when about to expire), or null when signed out. */
  getToken: () => Promise<string | null>;
  /** Renew after the relay refused the token; null when that is not possible. */
  refreshToken: () => Promise<string | null>;
  /** The workspace to show (`flaio workspace current`), or null when signed out. */
  workspace: () => TeamWorkspace | null;
  log?: (line: string) => void;
  now?: () => number;
  reconnectBaseMs?: number;
}

/** A socket to the relay, or why it could not be made. */
export function openSocket(url: string): { ws: WebSocket } | { error: string } {
  try {
    return { ws: new WebSocket(url) };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

/** One pending reconnect at a time; the delay doubles per attempt until a sign-in succeeds. */
export class Reconnector {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;

  constructor(
    private readonly baseMs: number,
    private readonly reconnect: () => void,
  ) {}

  schedule(): void {
    if (this.timer) return;
    const delay = reconnectDelay(this.attempt, this.baseMs);
    this.attempt += 1;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.reconnect();
    }, delay);
  }

  /** Signed in: the next drop starts from the base delay. */
  reset(): void {
    this.attempt = 0;
  }

  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
