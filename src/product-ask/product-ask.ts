import { randomBytes } from "node:crypto";
import type { AskProductResult } from "../contracts/ask-product.js";
import type {
  CliProductAskMsg,
  RelayAskProductResultMsg,
  RelayProductAgentHelloMsg,
} from "../contracts/product-agent.js";
import { PendingRequests } from "../memory/pending-requests.js";
import { framed, unanswered } from "./frame.js";
import { AskLimits } from "./limits.js";
import type { RememberedAnswer } from "./remembered.js";

export const ASK_TIMEOUT_MS = 95_000;
const LOST = "lost";

export type ProductAskSender = (msg: CliProductAskMsg) => void;

export interface ProductAskDeps {
  now?: () => number;
  timeoutMs?: number;
  remembered?: RememberedAnswer;
}

const newId = (): string => `ask_${randomBytes(8).toString("hex")}`;

export class ProductAsk {
  private sender: ProductAskSender | null = null;
  private helloId: string | null = null;
  private live: boolean | null = null;
  private connected = false;
  private readonly asks = new PendingRequests<RelayAskProductResultMsg>(newId);
  private readonly limits: AskLimits;
  private readonly timeoutMs: number;
  private readonly remembered: RememberedAnswer | null;

  constructor(deps: ProductAskDeps = {}) {
    this.limits = new AskLimits(deps.now);
    this.timeoutMs = deps.timeoutMs ?? ASK_TIMEOUT_MS;
    this.remembered = deps.remembered ?? null;
  }

  setSender(sender: ProductAskSender | null): void {
    this.sender = sender;
  }

  isAvailable(): boolean {
    return this.live ?? this.remembered?.read() === true;
  }

  relayConnected(): void {
    this.connected = true;
    this.live = null;
    this.helloId = newId();
    this.sender?.({ type: "cli_product_agent_hello", requestId: this.helloId });
  }

  relayDisconnected(): void {
    this.connected = false;
    this.live = null;
    this.helloId = null;
    this.asks.failAll(LOST);
  }

  handle(msg: RelayProductAgentHelloMsg | RelayAskProductResultMsg): void {
    if (msg.type === "relay_ask_product_result") {
      this.asks.settle(msg.requestId, msg);
    } else if (msg.requestId === this.helloId) {
      this.live = msg.orgIds.length > 0;
      this.remembered?.write(this.live);
    }
  }

  sessionClosed(sessionId: string): void {
    this.limits.forget(sessionId);
  }

  async ask(sessionId: string | null, question: string): Promise<AskProductResult> {
    const sender = this.sender;
    if (!sessionId || !sender || !this.connected || this.live === false) return unanswered("not_available");
    const limited = this.limits.begin(sessionId);
    if (limited) return limited;
    const { requestId, promise } = this.asks.open(this.timeoutMs, "timeout");
    sender({ type: "cli_ask_product", requestId, sessionId, question });
    const answer = await promise.then(framed, (error: Error) =>
      unanswered(error.message === LOST ? "not_available" : "timed_out"),
    );
    this.limits.finish(sessionId, answer);
    return answer;
  }
}
