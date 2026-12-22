import WebSocket from "ws";
import { ProductAgentInboundSchema, type CliProductAgentMsg, type ProductAgentInbound } from "../contracts/product-agent.js";
import { openSocket, Reconnector } from "../relay/team/team-connection.js";
import { refusalOf, type RefusalReply } from "./refuse.js";

const RECONNECT_BASE_MS = 1_000;
export const SILENCE_LIMIT_MS = 90_000;
export const REFUSED_SIGN_INS_MAX = 3;

export type TokenResult = { ok: true; token: string } | { ok: false; reason: "signed_out" | "offline" };

export interface LinkEvents {
  ready: () => void;
  lost: () => void;
  signedOut: () => void;
  message: (msg: ProductAgentInbound) => void;
  notice: (line: string) => void;
}

export interface LinkDeps {
  relayUrl: () => string;
  getToken: () => Promise<TokenResult>;
  refreshToken: () => Promise<TokenResult>;
  reconnectBaseMs?: number;
}

export interface ProductAgentLink {
  send: (msg: CliProductAgentMsg | RefusalReply) => boolean;
  close: () => void;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

class RelayLink implements ProductAgentLink {
  private ws: WebSocket | null = null;
  private closed = false;
  private signedIn = false;
  private refusedSignIns = 0;
  private silence: ReturnType<typeof setTimeout> | null = null;
  private readonly reconnector: Reconnector;

  constructor(
    private readonly deps: LinkDeps,
    private readonly events: LinkEvents,
  ) {
    this.reconnector = new Reconnector(deps.reconnectBaseMs ?? RECONNECT_BASE_MS, () => this.connect());
  }

  send(msg: CliProductAgentMsg | RefusalReply): boolean {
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
    const auth = await this.deps.getToken();
    if (this.closed) return;
    if (!auth.ok) {
      if (auth.reason === "signed_out") return this.events.signedOut();
      this.events.notice("Can't reach Flaio to renew the sign-in. Retrying.");
      return this.retry();
    }
    const { token } = auth;
    const opened = openSocket(this.deps.relayUrl());
    if ("error" in opened) throw new Error(opened.error);
    const { ws } = opened;
    this.ws = ws;
    ws.on("open", () => {
      this.watch(ws);
      this.send({ type: "cli_auth", token, role: "product_answerer" });
    });
    ws.on("message", (raw) => {
      this.watch(ws);
      if (!this.closed) this.read(parseJson(raw.toString()));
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

  private read(raw: unknown): void {
    const parsed = ProductAgentInboundSchema.safeParse(raw);
    if (parsed.success) return this.receive(parsed.data);
    const refusal = refusalOf(raw);
    if (!refusal) return;
    this.events.notice(refusal.line);
    if (refusal.reply) this.send(refusal.reply);
  }

  private async signInRefused(): Promise<void> {
    this.refusedSignIns += 1;
    const renewed = await this.deps.refreshToken().catch((): TokenResult => ({ ok: false, reason: "offline" }));
    const signedOut = !renewed.ok && renewed.reason === "signed_out";
    if (!this.closed && (signedOut || this.refusedSignIns >= REFUSED_SIGN_INS_MAX)) this.events.signedOut();
  }

  private receive(msg: ProductAgentInbound): void {
    if (msg.type === "relay_ping") {
      this.send({ type: "cli_pong" });
    } else if (msg.type === "relay_auth_ok") {
      this.signedIn = true;
      this.refusedSignIns = 0;
      this.reconnector.reset();
      this.events.ready();
    } else if (msg.type === "relay_auth_fail") {
      this.events.notice("Flaio refused the sign-in.");
      void this.signInRefused();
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
