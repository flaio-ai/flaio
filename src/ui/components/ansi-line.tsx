// One pre-composed ANSI line (see line.ts), drawn through <Transform> over a
// constant placeholder so changing text never reaches Ink's measure cache.

import React from "react";
import { Box, Transform } from "ink";

const PLACEHOLDER = " ";

export function AnsiLine({ text }: { text: string }): React.ReactElement {
  return (
    <Box height={1}>
      <Transform transform={() => text}>{PLACEHOLDER}</Transform>
    </Box>
  );
}
