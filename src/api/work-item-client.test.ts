import { describe, expect, it, vi } from "vitest";
import { TICKET_OUTCOME_UNKNOWN } from "../contracts/create-ticket-tool.js";
import { billing, created } from "../work-items/work-items.fixtures.js";
import { createWorkItem, listProducts, listProductsForRepository, TicketOutcomeUnknownError, WorkItemApiError } from "./work-item-client.js";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const KEY = "0b0e6a3e-8c0f-4a52-9f0b-2f7f7d1c9a11";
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
    expect(await createWorkItem({ ...item, syncTarget: null }, KEY, request)).toEqual(created());
    const [path, options] = request.mock.calls[0] ?? [];
    expect(path).toBe("/api/work-items");
    expect(options?.method).toBe("POST");
    expect(JSON.parse(String(options?.body))).toEqual({ ...item, syncTarget: null });
  });

  it("keeps the products of a product_required refusal", async () => {
    const refused = createWorkItem(item, KEY, async () => json(400, { error: "Choose the product", code: "product_required", products: [billing] }));
    await expect(refused).rejects.toBeInstanceOf(WorkItemApiError);
    await expect(refused).rejects.toMatchObject({ code: "product_required", products: [billing] });
  });

  it("says when to try again after too many requests", async () => {
    await expect(createWorkItem(item, KEY, async () => json(429, { error: "Too many requests", code: "rate_limited" }, { "Retry-After": "42" }))).rejects.toThrow(
      "Too many requests. Try again in 42 seconds.",
    );
  });

  const headersOf = (request: { mock: { calls: Array<[string, RequestInit?]> } }) =>
    request.mock.calls.map(([, options]) => new Headers(options?.headers).get("Idempotency-Key"));
  const answers = (...steps: Array<() => Response>) => {
    const queue = [...steps];
    return vi.fn(async (_path: string, _options?: RequestInit) => (queue.shift() ?? steps[steps.length - 1]!)());
  };
  const noAnswer = (): Response => {
    throw new TypeError("fetch failed");
  };
  const status = (code: number) => () => json(code, { error: "Could not reach the workspace, try again", code: "unavailable" });

  it("sends the Idempotency-Key and, after a 502, repeats once with the same key", async () => {
    const request = answers(status(502), () => json(200, created()));
    expect(await createWorkItem(item, KEY, request)).toEqual(created());
    expect(headersOf(request)).toEqual([KEY, KEY]);
    expect(request.mock.calls[1]?.[1]?.body).toBe(request.mock.calls[0]?.[1]?.body);
  });

  it("repeats once when there is no answer, then says the ticket may exist", async () => {
    const recovered = answers(noAnswer, () => json(200, created()));
    expect(await createWorkItem(item, KEY, recovered)).toEqual(created());
    const request = answers(noAnswer);
    const failure = await createWorkItem(item, KEY, request).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(TicketOutcomeUnknownError);
    expect(String(failure)).toMatch(/fetch failed.*may have been created/);
    expect(headersOf(request)).toEqual([KEY, KEY]);
  });

  it("does not repeat an answer it cannot read, and says the ticket may exist", async () => {
    const request = answers(() => json(201, { ok: 1 }));
    await expect(createWorkItem(item, KEY, request)).rejects.toBeInstanceOf(TicketOutcomeUnknownError);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([500, 502, 503, 504])("treats HTTP %i, also on the repeat, as an unknown outcome and not a refusal", async (code) => {
    const request = answers(status(code));
    const failure = await createWorkItem(item, KEY, request).catch((err: unknown) => err);
    expect(failure).not.toBeInstanceOf(WorkItemApiError);
    expect((failure as Error).message).toBe(`The Flaio relay answered with an error (HTTP ${code}). ${TICKET_OUTCOME_UNKNOWN}`);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("keeps the outcome unknown when the repeat is turned away for a reason that says nothing about the ticket", async () => {
    const limited = createWorkItem(item, KEY, answers(status(503), () => json(429, { error: "Too many requests", code: "rate_limited" })));
    await expect(limited).rejects.toThrow(/Too many requests.*may have been created/);
    const signedOut = createWorkItem(item, KEY, answers(status(503), () => {
      throw new Error("Session expired. Run `flaio login` again.");
    }));
    await expect(signedOut).rejects.toThrow(/flaio login.*may have been created/);
  });

  it("passes the relay's sentence on when the key belongs to another creation, and does not repeat", async () => {
    const error = "This Idempotency-Key belongs to a ticket that was not created with it. Send the request again with a new key";
    const request = answers(() => json(409, { error, code: "idempotency_key_taken" }));
    await expect(createWorkItem(item, KEY, request)).rejects.toMatchObject({ code: "idempotency_key_taken", message: expect.stringContaining(error) });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("reads the ticket's key when the relay sends one, and ignores an unusable one", async () => {
    const withKey = (key: unknown) => createWorkItem(item, KEY, async () => json(201, { ...created(), item: { ...created().item, key } }));
    expect((await withKey("PAY-12")).item.key).toBe("PAY-12");
    expect((await withKey(null)).item.key).toBeNull();
    expect((await withKey(12)).item.key).toBeUndefined();
    expect((await createWorkItem(item, KEY, async () => json(201, created()))).item.key).toBeUndefined();
  });

  it("passes sign-in errors through", async () => {
    await expect(
      createWorkItem(item, KEY, async () => {
        throw new Error("Session expired. Run `flaio login` again.");
      }),
    ).rejects.toThrow(/^Session expired\. Run `flaio login` again\.$/);
  });
});
