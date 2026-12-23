import { describe, expect, it, vi } from "vitest";
import type { LinkEvents } from "./link.js";
import { ProductAgentSession } from "./session.js";

const question = {
  type: "relay_product_question",
  questionId: "q1",
  round: 1,
  origin: "agent",
  question: "q",
  material: "m",
  expandable: [],
} as const;

describe("a stopped product agent", () => {
  it("starts no run for a question that arrives while it is closing", async () => {
    let events: LinkEvents | null = null;
    const answer = vi.fn();
    const session = new ProductAgentSession({
      productId: "p",
      answer,
      terminal: { say: () => undefined, question: () => undefined },
      connect: (given) => {
        events = given;
        return { send: () => true, close: () => undefined };
      },
    });
    const ended = session.start();
    session.end(0);
    events!.message({ ...question, expandable: [] });
    expect(await ended).toBe(0);
    expect(answer).not.toHaveBeenCalled();
  });
});
