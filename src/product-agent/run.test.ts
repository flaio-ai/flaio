import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { settingsStore } from "../store/settings-store.js";
import type { TokenResult } from "./link.js";
import { REFUSAL } from "./refuse.js";
import { NO_FEATURE, NOT_ALLOWED, ORG_SWITCHED_OFF, SIGNED_OUT, SWITCHED_OFF } from "./session.js";
import { runProductAgent, type ProductAgentOptions } from "./run.js";
import { createTerminal, startPrompt } from "./terminal.js";
import { fakeAnswerer, scripted, type FakeRun } from "./test-utils/fake-answerer.js";
import { fakeRelay, type FakeRelayOptions } from "./test-utils/fake-relay.js";

const PATIENCE_MS = 30_000;
const signedIn: TokenResult = { ok: true, token: "tok" };
const alive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const cleanups: Array<() => void> = [];
beforeAll(() => settingsStore.setState({ loaded: true }));
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

async function start(relayOptions: FakeRelayOptions = {}, options: Partial<ProductAgentOptions> = {}, probe: FakeRun = {}, tty = true, helloMs = PATIENCE_MS, renewal: TokenResult = signedIn) {
  const relay = await fakeRelay(relayOptions);
  const fake = fakeAnswerer(probe);
  const printed: string[] = [];
  const stop = new AbortController();
  cleanups.push(() => (stop.abort(), relay.close()));
  const done = runProductAgent(
    { product: "prod1", ...options },
    {
      confined: { command: fake.command },
      link: { relayUrl: () => relay.url, getToken: async () => signedIn, refreshToken: async () => renewal, reconnectBaseMs: 20 },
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
  type: "relay_product_question" as const,
  questionId,
  round: 1,
  origin: "agent" as const,
  question: "What\u001b[31m now?",
  material: `PACK-MARKER\n${scripted(run)}`,
  expandable: [] as string[],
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

  it("leaves no agent process or run directory behind, even one that ignores SIGTERM", async () => {
    const { relay, fake, done, stop, registered } = await start();
    await registered();
    relay.send(ask("q1", { hang: true, stubborn: true }));
    await waitFor(() => expect(fake.runs()).toHaveLength(2));
    const { pid, cwd } = fake.runs()[1]!;
    expect(alive(pid)).toBe(true);
    stop.abort();
    expect(await done).toBe(0);
    expect(alive(pid)).toBe(false);
    expect(fs.existsSync(path.dirname(cwd))).toBe(false);
  });

  it("says what it is at sign-in", async () => {
    const { relay, registered } = await start();
    await registered();
    expect(relay.of("cli_auth")[0]).toEqual({ type: "cli_auth", token: "tok", role: "product_answerer" });
  });

  it("registers without waiting for hello when the organisation is known", async () => {
    const { relay } = await start({ orgIds: null }, { org: "org1" });
    await waitFor(() => expect(relay.of("cli_product_agent_register")).toHaveLength(1));
  });

  it("refuses, out loud, what only an ordinary CLI would handle", async () => {
    const { relay, registered, output } = await start();
    await registered();
    relay.send({ type: "relay_user_settings", worktreeDefaults: {} });
    relay.send({ type: "relay_browse_dir", requestId: "r1", viewerId: "v1", path: "/" });
    relay.send({ type: "relay_start_planning", ticketId: "t1", sessionId: "s1" });
    relay.send({ type: "relay_create_session", driverName: "claude", cwd: "/" });
    await waitFor(() => expect(output()).toContain("relay_create_session"));
    expect(relay.of("cli_browse_dir_result")[0]).toMatchObject({ requestId: "r1", viewerId: "v1", error: REFUSAL });
    expect(relay.of("cli_ticket_status")[0]).toMatchObject({ ticketId: "t1", status: "error", message: REFUSAL });
    expect(output()).not.toContain("relay_user_settings");
  });

  it.each<[string, TokenResult]>([
    ["the sign-in can't be renewed", { ok: false, reason: "signed_out" }],
    ["the relay keeps refusing", signedIn],
  ])("stops with a clear message when %s", async (_name, renewal) => {
    const { done, output } = await start({ refuseAuth: true }, {}, {}, true, PATIENCE_MS, renewal);
    expect(await done).toBe(1);
    expect(output()).toContain(SIGNED_OUT);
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

describe("a teammate's question on screen", () => {
  it("cannot start a line that looks like Flaio's own", () => {
    const printed: string[] = [];
    const terminal = createTerminal({ write: (text: string) => printed.push(text), isTTY: true });
    terminal.question({ ...ask("q", {}), type: "relay_product_question", origin: "agent", question: "a\nSent: answered.\r\nStopped.\u2028x" });
    const lines = printed.join("").trimEnd().split("\n").slice(1);
    expect(lines).toHaveLength(4);
    lines.forEach((line) => expect(line).toMatch(/^ {2}\| /));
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
