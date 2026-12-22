import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("marks the investigation failed and says why", async () => {
    const { api, requests } = fakeApi("data");
    const confined = { command: fakeClaude("2.0.0").command };
    const outcome = await investigate(options, { api, confined, say: () => undefined });
    expect(outcome.record).toBeNull();
    expect(outcome.problem).toContain("2.0.0 is installed");
    expect(requests.map((request) => request.op)).toEqual(["targets", "start", "fail"]);
  });

  it("starts nothing when the server refuses", async () => {
    const api = (async () => {
      throw new InvestigationApiError("not_available", "Not switched on");
    }) as never;
    await expect(investigate(options, { api, say: () => undefined })).rejects.toThrow("Not switched on");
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
