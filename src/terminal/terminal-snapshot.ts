import serializeAddonModule from "@xterm/addon-serialize";
import type { Terminal } from "@xterm/headless";

const { SerializeAddon } = serializeAddonModule;

export const SNAPSHOT_SCROLLBACK_ROWS = 1_000;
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
  return (modes) =>
    `${FULL_RESET}${addon.serialize({ scrollback: SNAPSHOT_SCROLLBACK_ROWS })}${untrackedModeSequences(modes)}`;
}

export function chunkSnapshot(snapshot: string, maxChars: number = SNAPSHOT_CHUNK_CHARS): string[] {
  const lines = snapshot.split(/(?<=\r\n)/);
  return lines.reduce<string[]>((chunks, line) => {
    const last = chunks.at(-1);
    return last !== undefined && last.length + line.length <= maxChars
      ? [...chunks.slice(0, -1), last + line]
      : [...chunks, line];
  }, []);
}
