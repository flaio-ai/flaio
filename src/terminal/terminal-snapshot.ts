import serializeAddonModule from "@xterm/addon-serialize";
import type { Terminal } from "@xterm/headless";

const { SerializeAddon } = serializeAddonModule;

export const SNAPSHOT_SCROLLBACK_ROWS = 1_000;
export const BEHIND_FULL_SCREEN_SCROLLBACK_ROWS = 0;
export const SNAPSHOT_CHUNK_CHARS = 32 * 1024;

const FULL_RESET = "\x1bc";
const SGR_MOUSE_ON = "\x1b[?1006h";
const CURSOR_HIDDEN = "\x1b[?25l";

export interface UntrackedModes {
  sgrMouse: boolean;
  cursorVisible: boolean;
}

export type Snapshotter = (modes: UntrackedModes) => string;

export function untrackedModeSequences({ sgrMouse, cursorVisible }: UntrackedModes): string {
  return `${sgrMouse ? SGR_MOUSE_ON : ""}${cursorVisible ? "" : CURSOR_HIDDEN}`;
}

export function createSnapshotter(terminal: Terminal): Snapshotter {
  const addon = new SerializeAddon();
  terminal.loadAddon(addon);
  return (modes) => {
    const scrollback =
      terminal.buffer.active.type === "alternate" ? BEHIND_FULL_SCREEN_SCROLLBACK_ROWS : SNAPSHOT_SCROLLBACK_ROWS;
    return `${FULL_RESET}${addon.serialize({ scrollback })}${untrackedModeSequences(modes)}`;
  };
}

function lineEnds(snapshot: string): number[] {
  return [...snapshot.matchAll(/\r\n/g)].map((match) => match.index + 2);
}

export function chunkSnapshot(snapshot: string, maxChars: number = SNAPSHOT_CHUNK_CHARS): string[] {
  const ends = [...lineEnds(snapshot).filter((end) => end < snapshot.length), snapshot.length];
  const cuts = ends.reduce<number[]>((acc, end, i) => {
    const chunkStart = acc.at(-1) ?? 0;
    const lineStart = i === 0 ? 0 : (ends[i - 1] ?? 0);
    const overflows = end - chunkStart > maxChars && lineStart > chunkStart;
    // eslint-disable-next-line functional/immutable-data -- accumulator built here; copying it per line made chunking quadratic
    if (overflows) acc.push(lineStart);
    return acc;
  }, []);
  return [0, ...cuts].map((start, i) => snapshot.slice(start, cuts[i] ?? snapshot.length));
}
