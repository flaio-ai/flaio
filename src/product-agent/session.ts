import { randomBytes } from "node:crypto";
import {
  type ProductAgentInbound,
  type RelayAskProductResultMsg,
  type RelayProductAgentHelloMsg,
  type RelayProductAgentRegisteredMsg,
  type RelayProductQuestionMsg,
} from "../contracts/product-agent.js";
import { PendingRequests } from "../memory/pending-requests.js";
import type { AnswerOutcome } from "./answer.js";
import type { LinkEvents, ProductAgentLink } from "./link.js";
import { QuestionQueue } from "./queue.js";
import type { Terminal } from "./terminal.js";

export const HELLO_TIMEOUT_MS = 10_000;
export const REGISTER_TIMEOUT_MS = 15_000;
export const OWN_QUESTION_TIMEOUT_MS = 95_000;
export const FAILURES_IN_A_ROW_MAX = 3;
export const STOP_WAIT_MS = 3_000;

export const NO_FEATURE = "This Flaio platform has no product agent yet.";
export const SWITCHED_OFF = "The product agent isn't switched on for any of your organisations.";
export const ORG_SWITCHED_OFF = "The product agent isn't switched on for that organisation.";
export const SIGNED_OUT = "Signed out of Flaio. Run `flaio login`, then start the product agent again.";
export const NOT_ALLOWED = "Can't run the product agent for this product. You need contributor access, and the id must be right.";

export interface SessionDeps {
  productId: string;
  orgId?: string;
  connect: (events: LinkEvents) => ProductAgentLink;
  answer: (question: RelayProductQuestionMsg, timeoutMs: number, signal: AbortSignal) => Promise<AnswerOutcome>;
  terminal: Terminal;
  onRegistered?: () => void;
  now?: () => number;
  timeouts?: { hello?: number; register?: number };
}

const within = (work: Promise<void>, limitMs: number): Promise<void> =>
  new Promise((resolve) => {
    const limit = setTimeout(resolve, limitMs);
    void work.finally(() => {
      clearTimeout(limit);
      resolve();
    });
  });

const newId = (): string => `pa_${randomBytes(8).toString("hex")}`;

export class ProductAgentSession {
  private link: ProductAgentLink | null = null;
  private generation = 0;
  private failures = 0;
  private over = false;
  private registeredOrg: string | null = null;
  private settle: (code: number) => void = () => undefined;
  private readonly hellos = new PendingRequests<RelayProductAgentHelloMsg>(newId);
  private readonly registrations = new PendingRequests<RelayProductAgentRegisteredMsg>(newId);
  private readonly asks = new PendingRequests<RelayAskProductResultMsg>(newId);
  private readonly queue: QuestionQueue;

  constructor(private readonly deps: SessionDeps) {
    this.queue = new QuestionQueue({
      now: deps.now,
      run: (question, timeoutMs, signal) => this.run(question, timeoutMs, signal),
      skip: (question) => this.decline(question),
    });
  }

  start(): Promise<number> {
    const ended = new Promise<number>((resolve) => (this.settle = resolve));
    this.link = this.deps.connect({
      ready: () => void this.register(),
      lost: () => this.lost(),
      signedOut: () => this.end(1, SIGNED_OUT),
      message: (msg) => this.receive(msg),
      notice: (line) => this.deps.terminal.say(line),
    });
    return ended;
  }

  ask(question: string): Promise<RelayAskProductResultMsg> {
    const { requestId, promise } = this.asks.open(OWN_QUESTION_TIMEOUT_MS, "No answer in time.");
    if (!this.link?.send({ type: "cli_product_question", requestId, question })) this.asks.fail(requestId, "Not connected to Flaio.");
    return promise;
  }

  end(code: number, reason?: string): void {
    if (this.over) return;
    this.over = true;
    const closing = this.queue.clear();
    this.asks.failAll("The product agent stopped.");
    this.link?.send({ type: "cli_product_agent_unregister" });
    this.link?.close();
    if (reason) this.deps.terminal.say(reason);
    void within(closing, STOP_WAIT_MS).then(() => this.settle(code));
  }

  private lost(): void {
    this.generation += 1;
    this.queue.clear();
    this.hellos.failAll("lost");
    this.registrations.failAll("lost");
    this.asks.failAll("The connection to Flaio was lost.");
    this.deps.terminal.say("Lost the connection to Flaio. Reconnecting.");
  }

  private async register(): Promise<void> {
    if (this.over) return;
    const generation = this.generation;
    await this.tryRegister().catch((error: unknown) => {
      if (generation === this.generation) this.end(1, error instanceof Error ? error.message : String(error));
    });
  }

  private async tryRegister(): Promise<void> {
    const { orgId } = this.deps;
    const known = orgId ?? this.registeredOrg;
    const hello = this.hello();
    const early = known ? this.registerIn(known) : null;
    void early?.catch(() => undefined);
    const orgIds = await hello;
    if (orgIds.length === 0) throw new Error(SWITCHED_OFF);
    if (orgId && !orgIds.includes(orgId)) throw new Error(ORG_SWITCHED_OFF);
    const productName = await (early ??
      orgIds.reduce<Promise<string | null>>(
        (found, candidate) => found.then((name) => name ?? this.registerIn(candidate)),
        Promise.resolve(null),
      ));
    if (productName === null) throw new Error(NOT_ALLOWED);
    this.deps.terminal.say(
      `Answering questions about ${productName}. Teammates' agents use your Claude subscription while this runs. Ctrl-C to stop.`,
    );
    this.deps.onRegistered?.();
  }

  private hello(): Promise<string[]> {
    const { requestId, promise } = this.hellos.open(this.deps.timeouts?.hello ?? HELLO_TIMEOUT_MS, NO_FEATURE);
    this.link?.send({ type: "cli_product_agent_hello", requestId });
    return promise.then((reply) => reply.orgIds);
  }

  private registerIn(orgId: string): Promise<string | null> {
    const { requestId, promise } = this.registrations.open(this.deps.timeouts?.register ?? REGISTER_TIMEOUT_MS, NOT_ALLOWED);
    this.link?.send({ type: "cli_product_agent_register", requestId, orgId, productId: this.deps.productId });
    return promise.then((reply) => {
      if (reply.error !== null) return null;
      this.registeredOrg = orgId;
      return reply.productName ?? this.deps.productId;
    });
  }

  private receive(msg: ProductAgentInbound): void {
    if (this.over) return;
    if (msg.type === "relay_product_question") this.queue.push(msg);
    else if (msg.type === "relay_product_agent_hello") this.hellos.settle(msg.requestId, msg);
    else if (msg.type === "relay_product_agent_registered") this.registrations.settle(msg.requestId, msg);
    else if (msg.type === "relay_ask_product_result") this.asks.settle(msg.requestId, msg);
    else if (msg.type === "relay_product_agent_stopped") this.end(1, msg.reason);
  }

  private decline({ questionId }: RelayProductQuestionMsg): void {
    this.link?.send({ type: "cli_product_decline", questionId });
  }

  private async run(question: RelayProductQuestionMsg, timeoutMs: number, signal: AbortSignal): Promise<void> {
    this.deps.terminal.question(question);
    const outcome = await this.deps.answer(question, timeoutMs, signal).catch((): AnswerOutcome => ({ kind: "failed", reason: "error" }));
    if (signal.aborted) return;
    if (outcome.kind === "answer") {
      this.failures = 0;
      const { questionId, round } = question;
      this.link?.send({ type: "cli_product_answer", questionId, round, output: outcome.output });
      this.deps.terminal.say(`Sent: ${outcome.output.needRefs.length > 0 ? "asked for more material" : outcome.output.status}.`);
      return;
    }
    this.decline(question);
    if (outcome.kind === "refused") return this.end(1, outcome.reason);
    this.failures += 1;
    this.deps.terminal.say(`No answer sent: ${outcome.reason}.`);
    if (this.failures >= FAILURES_IN_A_ROW_MAX) this.end(1, `Stopping after ${FAILURES_IN_A_ROW_MAX} failed answers in a row.`);
  }
}
