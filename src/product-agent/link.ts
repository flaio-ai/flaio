import WebSocket from "ws";
import { ProductAgentInboundSchema, type CliProductAgentMsg, type ProductAgentInbound } from "../contracts/product-agent.js";
import { openSocket, Reconnector } from "../relay/team/team-connection.js";

const RECONNECT_BASE_MS = 1_000;
export const SILENCE_LIMIT_MS = 90_000;

export interface LinkEvents {
  ready: () => void;
  lost: () => void;
  message: (msg: ProductAgentInbound) => void;
  notice: (line: string) => void;
}

export interface LinkDeps {
  relayUrl: () => string;
  getToken: () => Promise<string | null>;
  refreshToken: () => Promise<string | null>;
  reconnectBaseMs?: number;
}

export interface ProductAgentLink {
  send: (msg: CliProductAgentMsg) => boolean;
  close: () => void;
}

function parseInbound(raw: string): ProductAgentInbound | null {
  try {
    const parsed = ProductAgentInboundSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

class RelayLink implements ProductAgentLink {
  private ws: WebSocket | null = null;
  private closed = false;
  private signedIn = false;
  private silence: ReturnType<typeof setTimeout> | null = null;
  private readonly reconnector: Reconnector;

  constructor(
    private readonly deps: LinkDeps,
    private readonly events: LinkEvents,
  ) {
    this.reconnector = new Reconnector(deps.reconnectBaseMs ?? RECONNECT_BASE_MS, () => this.connect());
  }

  send(msg: CliProductAgentMsg): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  close(): void {
    this.closed = true;
    this.reconnector.cancel();
    this.quiet();
    this.ws?.close(1000);
  }

  connect(): void {
    void this.open().catch((error: unknown) => {
      this.events.notice(`Can't reach Flaio: ${error instanceof Error ? error.message : String(error)}`);
      this.retry();
    });
  }

  private retry(): void {
    if (!this.closed) this.reconnector.schedule();
  }

  private quiet(): void {
    if (this.silence) clearTimeout(this.silence);
    this.silence = null;
  }

  private watch(ws: WebSocket): void {
    this.quiet();
    this.silence = setTimeout(() => ws.terminate(), SILENCE_LIMIT_MS);
    this.silence.unref?.();
  }

  private async open(): Promise<void> {
    const token = await this.deps.getToken();
    if (this.closed) return;
    if (!token) {
      this.events.notice("Not signed in. Run `flaio login`.");
      return this.retry();
    }
    const opened = openSocket(this.deps.relayUrl());
    if ("error" in opened) throw new Error(opened.error);
    const { ws } = opened;
    this.ws = ws;
    ws.on("open", () => {
      this.watch(ws);
      this.send({ type: "cli_auth", token });
    });
    ws.on("message", (raw) => {
      this.watch(ws);
      const msg = parseInbound(raw.toString());
      if (msg) this.receive(msg);
    });
    ws.on("error", (error) => this.events.notice(`Relay connection problem: ${error.message}`));
    ws.on("close", () => {
      this.quiet();
      const wasSignedIn = this.signedIn;
      this.signedIn = false;
      if (this.closed) return;
      if (wasSignedIn) this.events.lost();
      this.retry();
    });
  }

  private receive(msg: ProductAgentInbound): void {
    if (msg.type === "relay_ping") {
      this.send({ type: "cli_pong" });
    } else if (msg.type === "relay_auth_ok") {
      this.signedIn = true;
      this.reconnector.reset();
      this.events.ready();
    } else if (msg.type === "relay_auth_fail") {
      this.events.notice("Flaio refused the sign-in. If this keeps happening, run `flaio login`.");
      void this.deps.refreshToken().catch(() => null);
      this.ws?.close(1000);
    } else {
      this.events.message(msg);
    }
  }
}

export function connectProductAgent(deps: LinkDeps, events: LinkEvents): ProductAgentLink {
  const link = new RelayLink(deps, events);
  link.connect();
  return link;
}
