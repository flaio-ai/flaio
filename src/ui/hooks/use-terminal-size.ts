import { useWindowSize } from "ink";

/** Current terminal dimensions; re-renders when the terminal is resized. */
export function useTerminalSize(): { columns: number; rows: number } {
  return useWindowSize();
}
