import React from "react";
import { Box, Transform } from "ink";

const BAND_PLACEHOLDER = " ";

interface AttentionBandProps {
  line: string;
}

export function AttentionBand({ line }: AttentionBandProps): React.ReactElement {
  return (
    <Box height={1} flexShrink={0}>
      <Transform transform={() => line}>{BAND_PLACEHOLDER}</Transform>
    </Box>
  );
}
