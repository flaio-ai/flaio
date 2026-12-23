import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkItem, WorkItemApiError, type NewWorkItem } from "../api/work-item-client.js";
import { CreateTicketInput, CreateTicketOutput } from "../contracts/create-ticket-tool.js";
import { handleToolCall, ToolInputError, ToolNotAllowedError } from "../mcp/tool-handlers.js";
import { _clearToolHandlers, servableTools } from "../mcp/tool-registry.js";
import type { CreateTicketDeps } from "./create-ticket-tool.js";
import { registerCreateTicketTool } from "./index.js";
import { billing, created, docs, PAY, PLAT } from "./work-items.fixtures.js";

const payRef = { attachmentId: "a1", resourceId: "10001" };
const sessionCtx = { ticketId: null, jobId: null, sessionId: "s1", worktreePath: "/repo", toolset: "session" as const };
const ticketCtx = { ...sessionCtx, ticketId: "t1", toolset: "ticket" as const };

let sent: NewWorkItem[];

function setup(overrides: Partial<CreateTicketDeps> = {}) {
  const deps: CreateTicketDeps = {
    uid: () => "me",
    currentWorkspaceId: () => "acme",
    loadTicket: async () => ({ orgId: "other-org", workItemId: "local_9" }),
    listProducts: vi.fn(async () => [billing, docs]),
    repositoryRemote: vi.fn(async () => "https://github.com/acme/app"),
    createWorkItem: async (item) => {
      sent.push(item);
      return created({ state: "pending", target: PAY, targets: [PAY, PLAT] });
    },
    ...overrides,
  };
  registerCreateTicketTool(deps);
  return deps;
}

beforeEach(() => {
  sent = [];
  _clearToolHandlers();
});
afterEach(_clearToolHandlers);

describe("create_ticket", () => {
  it("files in the current workspace by repository, marked as made over MCP", async () => {
    const deps = setup();
    const out = await handleToolCall(sessionCtx, "create_ticket", { title: " Retry ", description: "Why", acceptanceCriteria: ["Retries 3 times"] });
    expect(out).toMatchObject({ id: "local_1", url: "https://flaio.ai/w/acme/board", product: "Billing", sync: "pending", board: "Jira · PAY Payments", boards: [] });
    expect(sent).toEqual([
      {
        workspaceId: "acme",
        title: "Retry",
        description: "Why",
        acceptanceCriteria: ["Retries 3 times"],
        remoteUrl: "https://github.com/acme/app",
        createdVia: "mcp",
      },
    ]);
    expect(deps.repositoryRemote).toHaveBeenCalledWith("/repo");
  });

  it("returns needs_board with the boards when no board resolves", async () => {
    setup({ createWorkItem: async () => created({ state: "needs_target", targets: [PAY, PLAT] }) });
    const out = await handleToolCall(sessionCtx, "create_ticket", { title: "T" });
    expect(out).toMatchObject({ sync: "needs_board", board: null, boards: ["Jira · PAY Payments", "Jira · PLAT Platform"] });
    expect(out.message).toMatch(/Do not create it again/);
  });

  it("never guesses from the repository when the ticket's product is not known: the agent has to name it", async () => {
    const deps = setup();
    const refusal = /not created[^]*productId[^]*Billing \(p1\)[^]*Docs \(p2\)/;
    await expect(handleToolCall(ticketCtx, "create_ticket", { title: "T" })).rejects.toThrow(refusal);
    await expect(handleToolCall(ticketCtx, "create_ticket", { title: "T", board: "none" })).rejects.toThrow(refusal);
    expect(sent).toEqual([]);
    expect(deps.listProducts).toHaveBeenCalledWith("other-org");
    await handleToolCall(ticketCtx, "create_ticket", { title: "T", productId: "p2" });
    await handleToolCall(ticketCtx, "create_ticket", { title: "T", board: "PAY" });
    expect(sent.map(({ workspaceId, productId, remoteUrl }) => ({ workspaceId, productId, remoteUrl }))).toEqual([
      { workspaceId: "other-org", productId: "p2", remoteUrl: undefined },
      { workspaceId: "other-org", productId: "p1", remoteUrl: undefined },
    ]);
  });

  it("treats a product the relay could not tell like one it did not return", async () => {
    setup({ loadTicket: async () => ({ orgId: "other-org", workItemId: "local_9", productId: null }) });
    await expect(handleToolCall(ticketCtx, "create_ticket", { title: "T" })).rejects.toThrow(/not created[^]*Billing \(p1\)[^]*Docs \(p2\)/);
    expect(sent).toEqual([]);
  });

  it("uses the only product when the ticket's product is not known", async () => {
    setup({ listProducts: async () => [docs] });
    await handleToolCall(ticketCtx, "create_ticket", { title: "T" });
    expect(sent).toEqual([{ workspaceId: "other-org", title: "T", productId: "p2", createdVia: "mcp" }]);
  });

  it("uses the ticket's product when the relay names it, unless another product is named", async () => {
    const deps = setup({ loadTicket: async () => ({ orgId: "other-org", workItemId: "local_9", productId: "p2" }) });
    await handleToolCall(ticketCtx, "create_ticket", { title: "T" });
    await handleToolCall(ticketCtx, "create_ticket", { title: "T", productId: "p1" });
    expect(sent).toEqual([
      { workspaceId: "other-org", title: "T", productId: "p2", createdVia: "mcp" },
      { workspaceId: "other-org", title: "T", productId: "p1", createdVia: "mcp" },
    ]);
    expect(deps.listProducts).not.toHaveBeenCalled();
    expect(deps.repositoryRemote).not.toHaveBeenCalled();
  });

  it("falls back to the repository only when the ticket has no board item; a ticket without an org is personal", async () => {
    setup({ loadTicket: async () => ({ orgId: null }) });
    await handleToolCall(ticketCtx, "create_ticket", { title: "T" });
    _clearToolHandlers();
    setup({ loadTicket: async () => ({ orgId: null, productId: null }) });
    await handleToolCall(ticketCtx, "create_ticket", { title: "T" });
    const expected = { workspaceId: "u_me", title: "T", remoteUrl: "https://github.com/acme/app", createdVia: "mcp" };
    expect(sent).toEqual([expected, expected]);
  });

  it("creates nothing when the session's ticket cannot be read", async () => {
    setup({
      loadTicket: async () => {
        throw new Error("Not Found");
      },
    });
    await expect(handleToolCall(ticketCtx, "create_ticket", { title: "T" })).rejects.toThrow(/not created.*Not Found/);
    expect(sent).toEqual([]);
  });

  it("sends a named board, and null for none", async () => {
    setup();
    await handleToolCall(sessionCtx, "create_ticket", { title: "T", board: "PAY" });
    await handleToolCall(sessionCtx, "create_ticket", { title: "T", board: "None", productId: "p1" });
    expect(sent.map(({ productId, syncTarget }) => ({ productId, syncTarget }))).toEqual([
      { productId: "p1", syncTarget: payRef },
      { productId: "p1", syncTarget: null },
    ]);
    await expect(handleToolCall(sessionCtx, "create_ticket", { title: "T", board: "nope" })).rejects.toThrow(/Boards to choose from/);
    expect(sent).toHaveLength(2);
  });

  it("lists the products when one has to be named", async () => {
    setup({
      createWorkItem: async () => {
        throw new WorkItemApiError("Choose", { code: "product_required", products: [billing, docs] });
      },
    });
    await expect(handleToolCall(sessionCtx, "create_ticket", { title: "T" })).rejects.toThrow(/productId[^]*Billing \(p1\)[^]*Docs \(p2\)/);
  });

  it("tells the agent the ticket may exist after a server error", async () => {
    const request = vi.fn(async () => Response.json({ error: "Could not reach the workspace, try again", code: "unavailable" }, { status: 503 }));
    setup({ createWorkItem: (item) => createWorkItem(item, request) });
    await expect(handleToolCall(sessionCtx, "create_ticket", { title: "T" })).rejects.toThrow(/HTTP 503\)\. The ticket may have been created: check the board/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("is offered only while signed in, and never to pull request agents", async () => {
    setup({ uid: () => null });
    expect(servableTools("session")).toEqual([]);
    await expect(handleToolCall(sessionCtx, "create_ticket", { title: "T" })).rejects.toThrow(/flaio login/);
    await expect(handleToolCall({ ...ticketCtx, toolset: "pr_review" }, "create_ticket", { title: "T" })).rejects.toBeInstanceOf(ToolNotAllowedError);
    _clearToolHandlers();
    setup();
    (["ticket", "orchestrator", "session"] as const).forEach((toolset) => expect(servableTools(toolset)).toContain("create_ticket"));
  });

  it("validates its input", async () => {
    setup();
    await expect(handleToolCall(sessionCtx, "create_ticket", { title: "  " })).rejects.toBeInstanceOf(ToolInputError);
    expect(CreateTicketInput.safeParse({ title: "x".repeat(501) }).success).toBe(false);
    expect(CreateTicketInput.safeParse({ title: "x", acceptanceCriteria: Array(31).fill("a") }).success).toBe(false);
    expect(CreateTicketOutput.safeParse({ id: "x", sync: "needs_target" }).success).toBe(false);
  });
});
