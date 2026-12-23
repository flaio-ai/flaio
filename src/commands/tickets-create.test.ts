import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { createWorkItem, WorkItemApiError, type CreatedWorkItem, type NewWorkItem, type ProductEntry } from "../api/work-item-client.js";
import { billing, created, docs, DOCS, PAY, PLAT } from "../work-items/work-items.fixtures.js";
import { runTicketsCreate, type TicketsCreateDeps, type TicketsCreateOptions } from "./tickets-create-flow.js";
import { canAskOnTerminal, registerTicketsCreateCommand } from "./tickets-create.js";

const payRef = { attachmentId: "a1", resourceId: "10001" };
const RUN_KEY = "5f2f1f52-5c1e-4a66-8b7f-3f3c1b0f0a10";
const REMOTE = "git@github.com:acme/app.git";
const productRequired = new WorkItemApiError("Could not create the ticket: Choose the product.", { code: "product_required", products: [billing, docs] });

/** A relay whose products are these, one of them holding the repository. */
const catalog = (products: ProductEntry[], repositoryProductId: string | null = null) => ({
  listProducts: vi.fn(async () => products),
  listProductsForRepository: vi.fn(async (_workspaceId: string, remoteUrl: string | null) => ({
    products,
    repositoryProductId: remoteUrl === null ? null : repositoryProductId,
  })),
});

function harness(overrides: Partial<TicketsCreateDeps> = {}, answers: Array<CreatedWorkItem | Error> = [created()]) {
  const sent: NewWorkItem[] = [];
  const keys: string[] = [];
  const text = { out: "", err: "" };
  const questions: Array<{ question: string; labels: readonly string[] }> = [];
  const deps: TicketsCreateDeps = {
    uid: "me",
    config: { id: "acme", name: "Acme", uid: "me" },
    cwd: "/repo",
    isInteractive: false,
    fetchWorkspaces: async () => [{ id: "beta", kind: "org", name: "Beta" }],
    ...catalog([billing, docs]),
    idempotencyKey: RUN_KEY,
    createWorkItem: async (item, idempotencyKey) => {
      const answer = answers[sent.length] ?? created();
      sent.push(item);
      keys.push(idempotencyKey);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    repositoryRemote: async () => REMOTE,
    readTextFile: async (path) => `from ${path}`,
    askChoice: async (question, labels) => {
      questions.push({ question, labels });
      return 0;
    },
    out: (t) => {
      text.out += t;
    },
    err: (t) => {
      text.err += t;
    },
    ...overrides,
  };
  return { deps, sent, keys, text, questions, run: (opts: Partial<TicketsCreateOptions> = {}) => runTicketsCreate(deps, { title: "Retry", ...opts }) };
}

describe("tickets create without a terminal", () => {
  it("sends what it has, lists nothing and asks nothing", async () => {
    const h = harness({}, [created({ state: "needs_target", targets: [PAY, PLAT] })]);
    expect(await h.run({ description: "Why" })).toBe(0);
    expect(h.sent).toEqual([{ workspaceId: "acme", title: "Retry", description: "Why", remoteUrl: REMOTE, createdVia: "cli" }]);
    expect(h.deps.listProducts).not.toHaveBeenCalled();
    expect(h.deps.listProductsForRepository).not.toHaveBeenCalled();
    expect(h.questions).toEqual([]);
    expect(h.text.out).toBe(
      "Product: Billing\nCreated local_1 in Todo\nNeeds a board: open the ticket in Flaio and choose where it syncs.\n  Jira · PAY Payments\n  Jira · PLAT Platform\nBoard: https://flaio.ai/w/acme/board\n",
    );
  });

  it("fails with the products to pass when the server needs one", async () => {
    const h = harness({}, [productRequired]);
    expect(await h.run()).toBe(1);
    expect(h.sent).toHaveLength(1);
    expect(h.text.err).toContain("--product:\n  Billing (p1)\n  Docs (p2)");
    expect(h.text.out).toBe("");
  });

  it("resolves --product, --board and --workspace", async () => {
    const h = harness();
    await h.run({ product: "Docs" });
    await h.run({ board: "PAY", workspace: "Beta" });
    await h.run({ product: "Billing", board: "none" });
    expect(h.sent).toEqual([
      { workspaceId: "acme", title: "Retry", productId: "p2", createdVia: "cli" },
      { workspaceId: "beta", title: "Retry", productId: "p1", syncTarget: payRef, createdVia: "cli" },
      { workspaceId: "acme", title: "Retry", productId: "p1", syncTarget: null, createdVia: "cli" },
    ]);
    expect(h.text.out).toContain("Not synced: Flaio only");
  });

  it("creates nothing for an unknown product, board or workspace", async () => {
    const h = harness();
    expect(await h.run({ product: "Nope" })).toBe(1);
    expect(await h.run({ board: "Nope" })).toBe(1);
    expect(await h.run({ workspace: "Nope" })).toBe(1);
    expect(h.sent).toEqual([]);
  });

  it("reads --description-file, and refuses it next to --description or when unreadable", async () => {
    const h = harness();
    await h.run({ descriptionFile: "spec.md" });
    expect(h.sent[0]?.description).toBe("from spec.md");
    expect(await h.run({ descriptionFile: "spec.md", description: "x" })).toBe(1);
    const unreadable = harness({ readTextFile: async () => Promise.reject(new Error("ENOENT")) });
    expect(await unreadable.run({ descriptionFile: "gone.md" })).toBe(1);
    expect(unreadable.text.err).toBe("Could not read gone.md: ENOENT\n");
    expect(unreadable.sent).toEqual([]);
  });

  it("--json prints the server's answer", async () => {
    const h = harness();
    await h.run({ json: true });
    expect(JSON.parse(h.text.out)).toEqual(created());
  });

  it("prints the tracker key and link when the answer has them, else the board it syncs to", async () => {
    const link = { provider: "jira", key: "PAY-212", url: "https://acme.atlassian.net/browse/PAY-212" };
    const h = harness({}, [created({ state: "pending", target: PAY, link }), created({ state: "pending", target: PAY })]);
    await h.run();
    expect(h.text.out).toContain("Jira: PAY-212  https://acme.atlassian.net/browse/PAY-212\n");
    await h.run();
    expect(h.text.out).toContain("Syncs to: Jira · PAY Payments\n");
  });

  it("prints the ticket's key when the relay sent one, and the same text as before without", async () => {
    const withKey = (key: string | null): CreatedWorkItem => ({ ...created(), item: { ...created().item, key } });
    const h = harness({}, [withKey("PAY-12"), withKey(null), created()]);
    await h.run();
    expect(h.text.out).toBe("Product: Billing\nCreated PAY-12 (local_1) in Todo\nBoard: https://flaio.ai/w/acme/board\n");
    h.text.out = "";
    await h.run();
    await h.run();
    expect(h.text.out).toBe("Product: Billing\nCreated local_1 in Todo\nBoard: https://flaio.ai/w/acme/board\n".repeat(2));
  });

  it("needs a login and a title", async () => {
    const h = harness({ uid: null });
    expect(await h.run()).toBe(1);
    expect(h.text.err).toContain("flaio login");
    expect(await harness().run({ title: "  " })).toBe(1);
  });
});

describe("tickets create in a terminal", () => {
  it("asks for the board of the only product when it has no default", async () => {
    const h = harness({ isInteractive: true, ...catalog([billing]) });
    expect(await h.run()).toBe(0);
    expect(h.questions).toEqual([
      { question: "Board for this ticket", labels: ["Jira · PAY Payments", "Jira · PLAT Platform", "Flaio only, don't sync"] },
    ]);
    expect(h.sent).toEqual([{ workspaceId: "acme", title: "Retry", productId: "p1", syncTarget: payRef, createdVia: "cli" }]);
    expect(h.text.out.match(/Product: Billing/g)).toHaveLength(1);
  });

  it("the last board choice keeps the ticket in Flaio", async () => {
    const h = harness({ isInteractive: true, ...catalog([billing]), askChoice: async (_q, labels) => labels.length - 1 });
    await h.run();
    expect(h.sent[0]?.syncTarget).toBeNull();
  });

  it("asks nothing when the product has a default or one board", async () => {
    const h = harness({ isInteractive: true, ...catalog([{ ...billing, defaultSyncTarget: payRef }]) });
    await h.run();
    expect(h.questions).toEqual([]);
    expect(h.sent[0]).toEqual({ workspaceId: "acme", title: "Retry", productId: "p1", createdVia: "cli" });
  });

  it("asks nothing in a repository whose product has one board, though another product has several", async () => {
    const h = harness({ isInteractive: true, ...catalog([billing, docs], "p2") }, [created({ state: "pending", target: DOCS }, { id: "p2", name: "Docs" })]);
    expect(await h.run()).toBe(0);
    expect(h.deps.listProductsForRepository).toHaveBeenCalledWith("acme", REMOTE);
    expect(h.questions).toEqual([]);
    expect(h.sent).toEqual([{ workspaceId: "acme", title: "Retry", productId: "p2", createdVia: "cli" }]);
    expect(h.text.out).toContain("Product: Docs (from this repository)\n");
  });

  it("asks only for the board when the repository's product needs one, and sends one create request", async () => {
    const h = harness({ isInteractive: true, ...catalog([billing, docs], "p1") });
    await h.run();
    expect(h.questions.map(({ question }) => question)).toEqual(["Board for this ticket"]);
    expect(h.sent).toEqual([{ workspaceId: "acme", title: "Retry", productId: "p1", syncTarget: payRef, createdVia: "cli" }]);
    expect(h.text.out.match(/Product: .*/g)).toEqual(["Product: Billing (from this repository)"]);
  });

  it("asks nothing when the repository's product has no board", async () => {
    const h = harness({ isInteractive: true, ...catalog([{ ...billing, syncTargets: [] }, docs], "p1") });
    await h.run();
    expect(h.questions).toEqual([]);
    expect(h.sent).toEqual([{ workspaceId: "acme", title: "Retry", productId: "p1", createdVia: "cli" }]);
    expect(h.text.out).toContain("Product: Billing (from this repository)\n");
  });

  it("asks for the product, then its board, when no repository settles it", async () => {
    const unlinked = harness({ isInteractive: true });
    const noRemote = harness({ isInteractive: true, ...catalog([billing, docs], "p2"), repositoryRemote: async () => null });
    await unlinked.run();
    await noRemote.run();
    expect(noRemote.deps.listProductsForRepository).toHaveBeenCalledWith("acme", null);
    [unlinked, noRemote].forEach((h) => {
      expect(h.questions.map(({ question }) => question)).toEqual(["Product for this ticket", "Board for this ticket"]);
      expect(h.sent).toEqual([{ workspaceId: "acme", title: "Retry", productId: "p1", syncTarget: payRef, createdVia: "cli" }]);
    });
  });

  it("creates nothing when the products cannot be listed", async () => {
    const h = harness({ isInteractive: true, listProductsForRepository: async () => Promise.reject(new Error("Could not reach the Flaio relay")) });
    expect(await h.run()).toBe(1);
    expect(h.sent).toEqual([]);
    expect(h.text.err).toBe("Could not reach the Flaio relay\n");
  });

  it("lets the server answer when the user has no products", async () => {
    const h = harness({ isInteractive: true, ...catalog([]) }, [created({}, null)]);
    expect(await h.run()).toBe(0);
    expect(h.questions).toEqual([]);
    expect(h.sent).toEqual([{ workspaceId: "acme", title: "Retry", remoteUrl: REMOTE, createdVia: "cli" }]);
  });

  it("asks for the product and tries once more when --board none leaves it to the server and it settles none", async () => {
    const h = harness({ isInteractive: true }, [productRequired]);
    expect(await h.run({ board: "none" })).toBe(0);
    expect(h.questions.map(({ question }) => question)).toEqual(["Product for this ticket"]);
    expect(h.sent).toEqual([
      { workspaceId: "acme", title: "Retry", syncTarget: null, remoteUrl: REMOTE, createdVia: "cli" },
      { workspaceId: "acme", title: "Retry", productId: "p1", syncTarget: null, createdVia: "cli" },
    ]);
    expect(h.keys).toEqual([RUN_KEY, RUN_KEY]);
  });

  it("creates nothing when the question is cancelled", async () => {
    const h = harness({ isInteractive: true, ...catalog([billing]), askChoice: async () => null });
    expect(await h.run()).toBe(1);
    expect(h.sent).toEqual([]);
    expect(h.text.err).toBe("Cancelled. No ticket was created.\n");
  });

  it("leaves the one repeat to createWorkItem", async () => {
    const h = harness({ isInteractive: true, ...catalog([docs]) }, [new Error("No answer from the Flaio relay")]);
    expect(await h.run()).toBe(1);
    expect(h.sent).toHaveLength(1);
  });

  it("says the ticket may exist when the repeat meets a server error too", async () => {
    const request = vi.fn(async () => Response.json({ error: "Could not reach the workspace, try again", code: "unavailable" }, { status: 503 }));
    const h = harness({ isInteractive: true, ...catalog([docs]), createWorkItem: (item, key) => createWorkItem(item, key, request) });
    expect(await h.run()).toBe(1);
    expect(h.text.err).toBe("The Flaio relay answered with an error (HTTP 503). The ticket may have been created: check the board before you try again.\n");
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe("canAskOnTerminal", () => {
  const tty = { isTTY: true };
  it("asks only when both ends are a terminal and the output is not JSON", () => {
    expect(canAskOnTerminal({}, { stdin: tty, stdout: tty })).toBe(true);
    expect(canAskOnTerminal({ json: true }, { stdin: tty, stdout: tty })).toBe(false);
    expect(canAskOnTerminal({}, { stdin: {}, stdout: tty })).toBe(false);
    expect(canAskOnTerminal({}, { stdin: tty, stdout: {} })).toBe(false);
  });
});

it("parses every flag", async () => {
  const run = vi.fn(async (_opts: TicketsCreateOptions) => {});
  const program = new Command();
  registerTicketsCreateCommand(program.command("tickets"), run);
  const flags = ["--title", "T", "--description", "D", "--description-file", "F", "--product", "P", "--board", "B", "--workspace", "W", "--json"];
  await program.parseAsync(["tickets", "create", ...flags], { from: "user" });
  expect(run).toHaveBeenCalledWith({ title: "T", description: "D", descriptionFile: "F", product: "P", board: "B", workspace: "W", json: true });
});
