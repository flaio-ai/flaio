import React from "react";
import { render } from "ink";
import { ChoicePrompt } from "./components/choice-prompt.js";

/** Asks on the terminal. Resolves with the index of the chosen label, or null when the user cancelled. */
export function askChoice(question: string, labels: readonly string[]): Promise<number | null> {
  return new Promise((resolve) => {
    const app = render(
      <ChoicePrompt
        question={question}
        labels={labels}
        onAnswer={(index) => {
          app.unmount();
          resolve(index);
        }}
      />,
      { exitOnCtrlC: false },
    );
  });
}
