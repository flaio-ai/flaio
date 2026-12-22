import type { RelayProductQuestionMsg } from "../contracts/product-agent.js";

export const QUESTION_BUDGET_MS = 75_000;
export const MINIMUM_RUN_MS = 15_000;
export const WAITING_MAX = 4;
const REMEMBERED_MAX = 50;

export type QuestionRun = (question: RelayProductQuestionMsg, timeoutMs: number, signal: AbortSignal) => Promise<void>;

export interface QuestionQueueDeps {
  run: QuestionRun;
  skip: (question: RelayProductQuestionMsg) => void;
  now?: () => number;
}

export class QuestionQueue {
  private waiting: readonly RelayProductQuestionMsg[] = [];
  private deadlines: ReadonlyMap<string, number> = new Map();
  private current: AbortController | null = null;
  private running: Promise<void> = Promise.resolve();

  constructor(private readonly deps: QuestionQueueDeps) {}

  push(question: RelayProductQuestionMsg): void {
    if (this.waiting.length >= WAITING_MAX) return this.deps.skip(question);
    const due = this.deadlines.get(question.questionId) ?? this.now() + QUESTION_BUDGET_MS;
    this.deadlines = new Map([...this.deadlines, [question.questionId, due] as const].slice(-REMEMBERED_MAX));
    this.waiting = [...this.waiting, question];
    this.next();
  }

  clear(): Promise<void> {
    this.waiting = [];
    this.deadlines = new Map();
    this.current?.abort();
    return this.running;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private next(): void {
    const [question, ...rest] = this.waiting;
    if (this.current || !question) return;
    this.waiting = rest;
    const remaining = (this.deadlines.get(question.questionId) ?? 0) - this.now();
    if (remaining < MINIMUM_RUN_MS) {
      this.deps.skip(question);
      this.next();
      return;
    }
    const controller = new AbortController();
    this.current = controller;
    const done = (): void => {
      this.current = null;
      this.next();
    };
    this.running = this.deps.run(question, remaining, controller.signal).then(done, done);
  }
}
