// A one-question list prompt for commands outside the TUI.

import React, { useState } from "react";
import { Box, Text, useInput } from "ink";

interface ChoicePromptProps {
  question: string;
  labels: readonly string[];
  /** Index of the chosen label; null when the user cancelled. */
  onAnswer: (index: number | null) => void;
}

export function ChoicePrompt({ question, labels, onAnswer }: ChoicePromptProps): React.ReactElement {
  const [selected, setSelected] = useState(0);

  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === "c")) return onAnswer(null);
    if (key.return) return onAnswer(selected);
    if (key.upArrow) return setSelected((index) => (index - 1 + labels.length) % labels.length);
    if (key.downArrow) return setSelected((index) => (index + 1) % labels.length);
  });

  return (
    <Box flexDirection="column">
      <Text>? {question}</Text>
      {labels.map((label, index) => (
        <Text key={`${index}-${label}`} {...(index === selected ? { color: "cyan" } : {})}>
          {index === selected ? "  > " : "    "}
          {label}
        </Text>
      ))}
    </Box>
  );
}
