import { createInterface } from "node:readline";
import { createStore } from "zustand/vanilla";
import { printable } from "../confined/printable.js";
import { PRODUCT_QUESTION_MAX, type RelayAskProductResultMsg, type RelayProductQuestionMsg } from "../contracts/product-agent.js";
import { renderOwnAnswer } from "./render.js";

export interface Terminal {
  say: (line: string) => void;
  question: (question: RelayProductQuestionMsg) => void;
}

export interface TerminalOutput {
  write: (text: string) => unknown;
  isTTY?: boolean;
}

const clock = (at: Date): string => at.toTimeString().slice(0, 5);

export function createTerminal(out: TerminalOutput = process.stdout, now: () => Date = () => new Date()): Terminal {
  const say = (line: string): void => void out.write(`${printable(line)}\n`);
  return {
    say,
    question: ({ origin, question, round }) => {
      const who = origin === "person" ? "your question" : "a question from a teammate's agent";
      const shown = out.isTTY && origin === "agent" ? `:\n  ${question}` : "";
      say(`${clock(now())} ${round > 1 ? "more material for" : "answering"} ${who}${shown}`);
    },
  };
}

export interface PromptOptions {
  ask: (question: string) => Promise<RelayAskProductResultMsg>;
  terminal: Terminal;
  quit: () => void;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

export function startPrompt({ ask, terminal, quit, input = process.stdin, output = process.stdout }: PromptOptions): () => void {
  const reader = createInterface({ input, output, prompt: "" });
  const asking = createStore(() => ({ busy: false }));
  reader.on("line", (line) => {
    const question = line.trim();
    if (!question) return;
    if (question.length > PRODUCT_QUESTION_MAX) return terminal.say(`Keep a question under ${PRODUCT_QUESTION_MAX} characters.`);
    if (asking.getState().busy) return terminal.say("Still answering your last question.");
    asking.setState({ busy: true });
    void ask(question)
      .then((result) => terminal.say(renderOwnAnswer(result)))
      .catch((error: Error) => terminal.say(error.message))
      .finally(() => asking.setState({ busy: false }));
  });
  reader.on("SIGINT", quit);
  reader.on("close", quit);
  return () => {
    reader.removeListener("close", quit);
    reader.close();
  };
}
