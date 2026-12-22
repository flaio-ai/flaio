import { describe, expect, it } from "vitest";
import type { RelayProductQuestionMsg } from "../contracts/product-agent.js";
import { QUESTION_BUDGET_MS, QuestionQueue, WAITING_MAX } from "./queue.js";

const question = (questionId: string, round = 1): RelayProductQuestionMsg => ({
  type: "relay_product_question",
  questionId,
  round,
  origin: "agent",
  question: "q",
  material: "m",
  expandable: [],
});

function setup() {
  let time = 0;
  const started: { id: string; timeoutMs: number; signal: AbortSignal; finish: () => void }[] = [];
  const skipped: string[] = [];
  const queue = new QuestionQueue({
    now: () => time,
    skip: (q) => skipped.push(q.questionId),
    run: (q, timeoutMs, signal) =>
      new Promise((resolve) => started.push({ id: q.questionId, timeoutMs, signal, finish: resolve })),
  });
  const finish = async () => {
    started.at(-1)!.finish();
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { queue, started, skipped, finish, advance: (ms: number) => (time += ms) };
}

describe("the question queue", () => {
  it("runs one at a time, in order, within what is left of each question's time", async () => {
    const { queue, started, finish, advance } = setup();
    queue.push(question("a"));
    queue.push(question("b"));
    expect(started.map((s) => s.id)).toEqual(["a"]);
    advance(30_000);
    await finish();
    expect(started.at(-1)).toMatchObject({ id: "b", timeoutMs: QUESTION_BUDGET_MS - 30_000 });
  });

  it("keeps the first deadline for a second round and skips one out of time", async () => {
    const { queue, started, skipped, finish, advance } = setup();
    queue.push(question("a"));
    advance(65_000);
    await finish();
    queue.push(question("a", 2));
    expect(skipped).toEqual(["a"]);
    expect(started).toHaveLength(1);
  });

  it("holds no more than the server would send", () => {
    const { queue, skipped } = setup();
    Array.from({ length: WAITING_MAX + 2 }, (_, i) => queue.push(question(`q${i}`)));
    expect(skipped).toEqual([`q${WAITING_MAX + 1}`]);
  });

  it("aborts the run and forgets the rest when cleared", async () => {
    const { queue, started, finish } = setup();
    queue.push(question("a"));
    queue.push(question("b"));
    queue.clear();
    expect(started[0]!.signal.aborted).toBe(true);
    await finish();
    expect(started).toHaveLength(1);
  });
});
