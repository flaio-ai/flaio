import { afterEach, describe, expect, it, vi } from "vitest";
import { runInvestigateCommand } from "../commands/investigate-command.js";
import { fakeClaude } from "../confined/test-utils/fake-claude.js";
import { callInvestigations, InvestigationApiError, investigationsUrl } from "./api.js";
import { investigate, showInvestigation } from "./investigate.js";
import { renderInvestigation } from "./render.js";
import { selectTarget } from "./target.js";
import { fakeApi, TARGET } from "./test-utils/fake-api.js";

vi.mock("../relay/relay-auth.js", () => ({
  getAuthToken: () => "access",
  hasUsableAccessToken: () => true,
  refreshAuthToken: async () => null,
}));

afterEach(() => vi.unstubAllGlobals());

const other = { ...TARGET, productId: "p2", productName: "Billing", repos: ["acme/billing"] };

describe("choosing the product", () => {
  it("takes the one matching the checkout or the name given", () => {
    expect(selectTarget([TARGET, other], undefined, "Acme/Billing")).toBe(other);
    expect(selectTarget([TARGET, other], "billing", null)).toBe(other);
    expect(selectTarget([TARGET], undefined, null)).toBe(TARGET);
  });

  it("asks when it can't tell, and says why when there is nothing to choose", () => {
    expect(() => selectTarget([TARGET, other], undefined, null)).toThrow("--product");
    expect(() => selectTarget([TARGET], "nope", null)).toThrow("--product");
    expect(() => selectTarget([], undefined, null)).toThrow("No product is open");
  });
});

describe("the server", () => {
  const answering = (status: number, body: string) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { status })),
    );

  it("is reached on the Flaio host with the CLI's sign-in", async () => {
    answering(200, "{}");
    await callInvestigations({ op: "targets" });
    expect(investigationsUrl()).toBe("https://flaio.ai/api/cli/investigations");
    expect(fetch).toHaveBeenCalledWith(investigationsUrl(), expect.objectContaining({ redirect: "error" }));
  });

  it.each([
    [404, "<html>", "aren't available on this Flaio server"],
    [200, "<!DOCTYPE html>", "answered 200"],
    [403, '{"error":{"code":"forbidden","message":"You need contributor access"}}', "contributor access"],
  ])("explains a %s answer", async (status, body, message) => {
    answering(status, body);
    await expect(callInvestigations({ op: "targets" })).rejects.toThrow(message);
  });
});

describe("a run that yields no finding", () => {
  const options = { issueId: "9001", useCode: false, cwd: process.cwd() };

  it.each([
    ["an old Claude Code", { command: fakeClaude("2.0.0").command }, "2.0.0 is installed"],
    ["no Claude Code", { command: "/nonexistent/claude" }, "wasn't found"],
    ["Windows", { platform: "win32" as const }, "macOS or Linux"],
  ])("asks the server for nothing with %s, so no daily slot is used", async (_, confined, message) => {
    const { api, requests } = fakeApi("data");
    await expect(investigate(options, { api, confined, say: () => undefined })).rejects.toThrow(message);
    expect(requests).toEqual([]);
  });

  it("marks a started investigation failed, without waiting for ever", async () => {
    const { api, requests } = fakeApi("data");
    const lines: string[] = [];
    const hostile = fakeApi("data", [{ ...TARGET, productName: "Shop\u001b]52;c;AAAA\u0007\u202e" }]);
    const confined = { command: fakeClaude().command };
    const outcome = await investigate(options, { api, confined, say: () => undefined });
    expect(outcome.record).toBeNull();
    expect(requests.map((request) => request.op)).toEqual(["targets", "start", "fail"]);
    await investigate(options, { api: hostile.api, confined, say: (line) => lines.push(line) });
    expect(lines.join("\n")).toContain("Shop");
    expect(lines.join("\n")).not.toMatch(/\u001b|\u0007|\u202e/);
  });

  it("surfaces the server's refusal once the machine passes the check", async () => {
    const api = vi.fn(async () => {
      throw new InvestigationApiError("not_available", "Not switched on");
    });
    const confined = { command: fakeClaude().command };
    await expect(investigate(options, { api: api as never, confined, say: () => undefined })).rejects.toThrow("Not switched on");
    expect(api).toHaveBeenCalledExactlyOnceWith({ op: "targets" });
  });
});

describe("the command's output", () => {
  it("strips control sequences from server messages before printing them", async () => {
    const written: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => written.push(String(chunk)) > 0);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"error":{"code":"x","message":"bad\\u001b[2J\\u0007 news"}}', { status: 403 })),
    );
    await expect(runInvestigateCommand(undefined, { code: true, show: "inv1" })).resolves.toBe(1);
    expect(written.join("")).toBe("bad news\n");
    vi.restoreAllMocks();
  });
});

describe("showing a finding", () => {
  it("strips terminal control characters from everything shown", () => {
    const text = renderInvestigation({
      id: "inv1",
      productId: "p1",
      sentryIssueId: "9001",
      issueUrl: null,
      status: "submitted",
      deniedAttempts: 2,
      finding: {
        cause: { status: "identified", summary: "bad\u001b]52;c;AAAA\u0007 thing\u001b[2J" },
        confidence: "low",
        impact: "some",
        notChecked: ["x"],
        evidence: [{ type: "code", path: "a.ts", line: 1, url: "https://github.com/a/b" }],
        confidenceCapped: true,
      },
    });
    expect(text).not.toMatch(/\u001b|\u0007/);
    expect(text).toContain("low (lowered by Flaio)");
    expect(text).toContain("2 action(s)");
  });

  it("looks only in the organisations the user can investigate", async () => {
    const { api, requests } = fakeApi("data", []);
    await expect(showInvestigation("inv1", undefined, api)).resolves.toBeNull();
    expect(requests.map((request) => request.op)).toEqual(["targets"]);
  });
});
