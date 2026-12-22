import { PassThrough } from "node:stream";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { settingsStore } from "../store/settings-store.js";
import { NO_FEATURE, NOT_ALLOWED, ORG_SWITCHED_OFF, SWITCHED_OFF } from "./session.js";
import { runProductAgent, type ProductAgentOptions } from "./run.js";
import { createTerminal, startPrompt } from "./terminal.js";
import { fakeAnswerer, scripted, type FakeRun } from "./test-utils/fake-answerer.js";
import { fakeRelay, type FakeRelayOptions } from "./test-utils/fake-relay.js";

const PATIENCE_MS = 30_000;
const cleanups: Array<() => void> = [];
beforeAll(() => settingsStore.setState({ loaded: true }));
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

async function start(relayOptions: FakeRelayOptions = {}, options: Partial<ProductAgentOptions> = {}, probe: FakeRun = {}, tty = true, helloMs = PATIENCE_MS) {
  const relay = await fakeRelay(relayOptions);
  const fake = fakeAnswerer(probe);
  const printed: string[] = [];
  const stop = new AbortController();
  cleanups.push(() => (stop.abort(), relay.close()));
  const done = runProductAgent(
    { product: "prod1", ...options },
    {
      confined: { command: fake.command },
      link: { relayUrl: () => relay.url, getToken: async () => "tok", refreshToken: async () => "tok", reconnectBaseMs: 20 },
      terminal: createTerminal({ write: (text: string) => printed.push(text), isTTY: tty }),
      signal: stop.signal,
      timeouts: { hello: helloMs, register: PATIENCE_MS },
    },
  );
  const output = () => printed.join("");
  const registered = () => vi.waitFor(() => expect(output()).toContain("Answering questions about"), { timeout: PATIENCE_MS });
  return { relay, fake, done, stop, output, registered };
}

const answered = { status: "answered", answer: "SECRET-ANSWER", cites: ["B1"], needRefs: [], proposals: [] };
const ask = (questionId: string, run: FakeRun, extra: object = {}) => ({
  type: "relay_product_question",
  questionId,
  round: 1,
  origin: "agent",
  question: "What\u001b[31m now?",
  material: `PACK-MARKER\n${scripted(run)}`,
  expandable: [],
  ...extra,
});
const waitFor = <T>(check: () => T) => vi.waitFor(check, { timeout: PATIENCE_MS });

describe("flaio product-agent", { timeout: 90_000 }, () => {
  it("checks itself, registers, answers and unregisters when stopped", async () => {
    const { relay, fake, done, stop, output, registered } = await start();
    await registered();
    expect(fake.runs()).toHaveLength(1);
    relay.send(ask("q1", { output: answered }));
    await waitFor(() => expect(relay.of("cli_product_answer")).toHaveLength(1));
    expect(relay.of("cli_product_answer")[0]).toMatchObject({ questionId: "q1", round: 1, output: answered });
    expect(output()).toContain("What now?");
    expect(output()).not.toContain("\u001b");
    expect(output()).not.toContain("SECRET-ANSWER");
    expect(output()).not.toContain("PACK-MARKER");
    stop.abort();
    expect(await done).toBe(0);
    await waitFor(() => expect(relay.of("cli_product_agent_unregister")).toHaveLength(1));
  });

  it("never prints a teammate's question without a terminal", async () => {
    const { relay, output, registered } = await start({}, {}, {}, false);
    await registered();
    relay.send(ask("q1", { output: answered }));
    await waitFor(() => expect(relay.of("cli_product_answer")).toHaveLength(1));
    expect(output()).not.toContain("now?");
  });

  it("declines a failed or discarded run and stops after three in a row", async () => {
    const { relay, done, registered } = await start();
    await registered();
    relay.send(ask("q1", { output: answered, tool: "Bash" }));
    relay.send(ask("q2", { fail: true }));
    relay.send(ask("q3", { output: {} }));
    expect(await done).toBe(1);
    await waitFor(() => expect(relay.of("cli_product_decline").map((m) => m["questionId"])).toEqual(["q1", "q2", "q3"]));
    expect(relay.of("cli_product_answer")).toEqual([]);
  });

  it("declines and leaves at once when a run cannot be confined", async () => {
    const { relay, done, registered, output } = await start();
    await registered();
    relay.send(ask("q1", { init: { permissionMode: "bypassPermissions" } }));
    expect(await done).toBe(1);
    expect(output()).toContain("couldn't confine");
    await waitFor(() => expect(relay.of("cli_product_decline")).toHaveLength(1));
  });

  it("aborts and exits when the relay stops it", async () => {
    const { relay, done, registered, output } = await start();
    await registered();
    relay.send(ask("q1", { hang: true }));
    relay.send({ type: "relay_product_agent_stopped", reason: "You can no longer run it." });
    expect(await done).toBe(1);
    expect(output()).toContain("You can no longer run it.");
    expect(relay.of("cli_product_answer")).toEqual([]);
  });

  it("registers again after a reconnect", async () => {
    const { relay, registered } = await start();
    await registered();
    relay.drop();
    await waitFor(() => expect(relay.of("cli_product_agent_register")).toHaveLength(2));
  });

  it("tries each organisation until one accepts", async () => {
    const { relay, registered } = await start({ orgIds: ["a", "b"], accept: (org) => org === "b" });
    await registered();
    expect(relay.of("cli_product_agent_register").map((m) => m["orgId"])).toEqual(["a", "b"]);
  });

  it.each<[string, FakeRelayOptions, Partial<ProductAgentOptions>, string]>([
    ["an old relay", { orgIds: null }, {}, NO_FEATURE],
    ["the switch off", { orgIds: [] }, {}, SWITCHED_OFF],
    ["the switch off for the named organisation", {}, { org: "other" }, ORG_SWITCHED_OFF],
    ["no contributor access", { accept: () => false }, {}, NOT_ALLOWED],
  ])("refuses with %s", async (_name, relayOptions, options, message) => {
    const hello = relayOptions.orgIds === null ? 500 : PATIENCE_MS;
    const { done, output } = await start(relayOptions, options, {}, true, hello);
    expect(await done).toBe(1);
    expect(output()).toContain(message);
  });

  it("registers nothing when the start-up check fails", async () => {
    const { relay, done, output } = await start({}, {}, { fail: true });
    expect(await done).toBe(1);
    expect(output()).toContain("Nothing was registered.");
    expect(relay.received).toEqual([]);
  });

  it("refuses an old Claude Code and a bad id before anything runs", async () => {
    const printed: string[] = [];
    const terminal = createTerminal({ write: (text: string) => printed.push(text) });
    const old = fakeAnswerer({}, "2.1.100");
    expect(await runProductAgent({ product: "p" }, { terminal, confined: { command: old.command } })).toBe(1);
    expect(await runProductAgent({ product: "../x" }, { terminal })).toBe(1);
    expect(printed.join("")).toContain("2.1.100");
    expect(old.runs()).toEqual([]);
  });
});

describe("the person's own prompt", () => {
  it("asks one question at a time and prints the answer with its sources", async () => {
    const printed: string[] = [];
    const input = new PassThrough();
    let settle: (value: never) => void = () => undefined;
    const asked: string[] = [];
    const stop = startPrompt({
      input,
      output: new PassThrough(),
      quit: () => undefined,
      terminal: createTerminal({ write: (text: string) => printed.push(text) }),
      ask: (question) => (asked.push(question), new Promise((resolve) => (settle = resolve as typeof settle))),
    });
    input.write("first?\nsecond?\n");
    await waitFor(() => expect(printed.join("")).toContain("Still answering"));
    settle({
      status: "answered",
      answer: "Yes.",
      sources: [{ ref: "B1", label: "Brief", date: "2026-12-01", url: null }],
      proposals: 1,
    } as never);
    await waitFor(() => expect(printed.join("")).toContain("[B1] Brief, 2026-12-01"));
    expect(printed.join("")).toContain("1 proposal(s)");
    expect(asked).toEqual(["first?"]);
    stop();
  });
});
