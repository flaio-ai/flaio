import { createStore } from "zustand/vanilla";
import { confinementPreflight, type ConfinedDeps } from "../confined/index.js";
import { relayEndpoint } from "../relay/endpoints.js";
import { getAuthToken, getTokenExpiry, refreshAuthTokenDetailed } from "../relay/relay-auth.js";
import { settingsStore } from "../store/settings-store.js";
import { answerQuestion } from "./answer.js";
import { connectProductAgent, type LinkDeps, type TokenResult } from "./link.js";
import { probeConfinement } from "./probe.js";
import { ProductAgentSession } from "./session.js";
import { createTerminal, startPrompt, type Terminal } from "./terminal.js";

export interface ProductAgentOptions {
  product: string;
  org?: string;
  model?: string;
}

export interface ProductAgentDeps {
  confined?: Partial<ConfinedDeps>;
  link?: Partial<LinkDeps>;
  terminal?: Terminal;
  interactive?: boolean;
  signal?: AbortSignal;
  timeouts?: { hello?: number; register?: number };
}

const RENEW_MARGIN_MS = 30_000;
const ID = /^[A-Za-z0-9_-]{1,128}$/;

async function renewedToken(): Promise<TokenResult> {
  const renewed = await refreshAuthTokenDetailed();
  if (renewed.ok) return { ok: true, token: renewed.token };
  return { ok: false, reason: renewed.reason === "network" ? "offline" : "signed_out" };
}

async function usableToken(): Promise<TokenResult> {
  settingsStore.getState().reloadTokens();
  const token = getAuthToken();
  const expiry = token ? getTokenExpiry(token) : null;
  return token && (expiry === null || expiry * 1000 - Date.now() > RENEW_MARGIN_MS) ? { ok: true, token } : renewedToken();
}

const relayUrl = (): string => relayEndpoint(settingsStore.getState().config.relay.relayUrl);

export async function runProductAgent(options: ProductAgentOptions, deps: ProductAgentDeps = {}): Promise<number> {
  const terminal = deps.terminal ?? createTerminal();
  const refuse = (line: string): number => {
    terminal.say(line);
    return 1;
  };
  if (![options.product, options.org ?? "org"].every((value) => ID.test(value))) return refuse("That isn't a valid id.");
  if (!settingsStore.getState().loaded) settingsStore.getState().load();
  const unfit = await confinementPreflight(deps.confined);
  if (unfit) return refuse(unfit);
  const link: LinkDeps = { relayUrl, getToken: usableToken, refreshToken: renewedToken, ...deps.link };
  const auth = await link.getToken();
  if (!auth.ok) return refuse(auth.reason === "offline" ? "Can't reach Flaio to sign in. Try again." : "Not signed in. Run `flaio login`.");
  terminal.say("Checking that Claude Code can run confined (one short call on your subscription)...");
  const problem = await probeConfinement({ model: options.model, deps: deps.confined, signal: deps.signal });
  if (deps.signal?.aborted) return 0;
  if (problem) return refuse(`${problem}\nNothing was registered.`);
  return serve(options, deps, link, terminal);
}

function serve(options: ProductAgentOptions, deps: ProductAgentDeps, link: LinkDeps, terminal: Terminal): Promise<number> {
  const prompt = createStore<{ stop: (() => void) | null }>(() => ({ stop: null }));
  const session: ProductAgentSession = new ProductAgentSession({
    productId: options.product,
    orgId: options.org,
    terminal,
    timeouts: deps.timeouts,
    connect: (events) => connectProductAgent(link, events),
    answer: (question, timeoutMs, signal) =>
      answerQuestion(question, { timeoutMs, signal, model: options.model, deps: deps.confined }),
    onRegistered: () => {
      if (!deps.interactive || prompt.getState().stop) return;
      terminal.say("You can ask your own questions here, one line each.");
      const stop = startPrompt({ terminal, ask: (question) => session.ask(question), quit: () => session.end(0, "Stopped.") });
      prompt.setState({ stop });
    },
  });
  const onAbort = (): void => session.end(0, "Stopped.");
  const ended = session.start();
  deps.signal?.addEventListener("abort", onAbort, { once: true });
  return ended.finally(() => {
    deps.signal?.removeEventListener("abort", onAbort);
    prompt.getState().stop?.();
  });
}
