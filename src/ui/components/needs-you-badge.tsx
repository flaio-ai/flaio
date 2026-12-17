import React from "react";
import { Text } from "ink";
import { useNeedsYou } from "../hooks/use-team.js";

/** "! 2 need you · Alt+T": the Needs you list (yours, and teammates' questions). */
export function NeedsYouBadge(): React.ReactElement | null {
  const count = useNeedsYou().length;
  if (count === 0) return null;
  return (
    <Text>
      <Text color="#FFA500" bold>! {count} need{count === 1 ? "s" : ""} you</Text>
      <Text dimColor> · Alt+T | </Text>
    </Text>
  );
}
