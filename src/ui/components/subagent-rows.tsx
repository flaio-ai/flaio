import React from "react";
import { Box, Transform } from "ink";

const ROW_PLACEHOLDER = " ";

interface SubagentRowsProps {
  lines: readonly string[];
}

export function SubagentRows({ lines }: SubagentRowsProps): React.ReactElement | null {
  if (lines.length === 0) return null;
  return (
    <Box flexDirection="column" paddingX={1} marginLeft={1} flexShrink={0}>
      {lines.map((line, i) => (
        <Box key={i} height={1}>
          <Transform transform={() => line}>{ROW_PLACEHOLDER}</Transform>
        </Box>
      ))}
    </Box>
  );
}
