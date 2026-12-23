import { describe, expect, it, vi } from "vitest";
import { TICKET_OUTCOME_UNKNOWN } from "../contracts/create-ticket-tool.js";
import { billing, created } from "../work-items/work-items.fixtures.js";
import { createWorkItem, listProducts, listProductsForRepository, WorkItemApiError } from "./work-item-client.js";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const item = { workspaceId: "acme", title: "Retry", createdVia: "cli" as const };

describe("listProducts", () => {
  it("asks for one workspace and returns its products", async () => {
    const request = vi.fn(async () => json(200, { products: [billing] }));
    expect(await listProducts("u_a b", request)).toEqual([billing]);
    expect(request).toHaveBeenCalledWith("/api/products?workspaceId=u_a+b", expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it("explains an older relay, a refusal and an invalid body", async () => {
    await expect(listProducts("acme", async () => new Response("", { status: 404 }))).rejects.toThrow("cannot create tickets yet");
    await expect(listProducts("acme", async () => json(403, { error: "No access", code: "workspace_forbidden" }))).rejects.toMatchObject({
      message: "Could not list products: No access.",
      code: "workspace_forbidden",
    });
    await expect(listProducts("acme", async () => json(200, { products: "x" }))).rejects.toThrow("invalid product list");
  });

  it("removes terminal control sequences from names", async () => {
    const [product] = await listProducts("acme", async () => json(200, { products: [{ ...billing, name: "Bil\u001b[31mling\u0007" }] }));
    expect(product?.name).toBe("Billing");
  });
});

describe("listProductsForRepository", () => {
  it("sends the remote and returns the product that holds it", async () => {
    const request = vi.fn(async () => json(200, { products: [billing], repositoryProductId: "p1" }));
    expect(await listProductsForRepository("acme", "git@github.com:acme/app.git", request)).toEqual({ products: [billing], repositoryProductId: "p1" });
    expect(request).toHaveBeenCalledWith("/api/products?workspaceId=acme&remoteUrl=git%40github.com%3Aacme%2Fapp.git", expect.anything());
  });

  it("names no product without a match, or on a relay that does not say", async () => {
    const replies = [{ products: [billing], repositoryProductId: null }, { products: [billing] }];
    const lists = await Promise.all(replies.map((reply) => listProductsForRepository("acme", null, async () => json(200, reply))));
    expect(lists.map(({ repositoryProductId }) => repositoryProductId)).toEqual([null, null]);
  });
});

describe("createWorkItem", () => {
  it("posts the ticket and returns the answer", async () => {
    const request = vi.fn(async (_path: string, _options?: RequestInit) => json(201, created()));
    expect(await createWorkItem({ ...item, syncTarget: null }, request)).toEqual(created());
    const [path, options] = request.mock.calls[0] ?? [];
    expect(path).toBe("/api/work-items");
    expect(options?.method).toBe("POST");
    expect(JSON.parse(String(options?.body))).toEqual({ ...item, syncTarget: null });
  });

  it("keeps the products of a product_required refusal", async () => {
    const refused = createWorkItem(item, async () => json(400, { error: "Choose the product", code: "product_required", products: [billing] }));
    await expect(refused).rejects.toBeInstanceOf(WorkItemApiError);
    await expect(refused).rejects.toMatchObject({ code: "product_required", products: [billing] });
  });

  it("says when to try again after too many requests", async () => {
    await expect(createWorkItem(item, async () => json(429, { error: "Too many requests", code: "rate_limited" }, { "Retry-After": "42" }))).rejects.toThrow(
      "Too many requests. Try again in 42 seconds.",
    );
  });

  it("never repeats a request without an answer, and says the ticket may exist", async () => {
    const request = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(createWorkItem(item, request)).rejects.toThrow(/fetch failed.*may have been created/);
    expect(request).toHaveBeenCalledTimes(1);
    await expect(createWorkItem(item, async () => json(201, { ok: 1 }))).rejects.toThrow(/may have been created/);
  });

  it.each([500, 502, 503, 504])("treats HTTP %i as an unknown outcome, not a refusal, and does not repeat the request", async (status) => {
    const request = vi.fn(async () => json(status, { error: "Could not reach the workspace, try again", code: "unavailable" }));
    const failure = await createWorkItem(item, request).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(WorkItemApiError);
    expect(String(failure)).toBe(`Error: The Flaio relay answered with an error (HTTP ${status}). ${TICKET_OUTCOME_UNKNOWN}`);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("passes sign-in errors through", async () => {
    await expect(
      createWorkItem(item, async () => {
        throw new Error("Session expired. Run `flaio login` again.");
      }),
    ).rejects.toThrow(/^Session expired\. Run `flaio login` again\.$/);
  });
});
