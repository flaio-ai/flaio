export type MouseTrackingMode = "none" | "x10" | "vt200" | "drag" | "any";

export interface ReplayModes {
  alternateScreen: boolean;
  mouseTrackingMode: MouseTrackingMode;
  sgrMouse: boolean;
  applicationCursorKeys: boolean;
  applicationKeypad: boolean;
  bracketedPaste: boolean;
  sendFocus: boolean;
  cursorVisible: boolean;
}

const MOUSE_TRACKING_DECSET: Readonly<Record<Exclude<MouseTrackingMode, "none">, number>> = {
  x10: 9,
  vt200: 1000,
  drag: 1002,
  any: 1003,
};

const ALTERNATE_SCREEN_MODES: ReadonlySet<string> = new Set(["47", "1047", "1049"]);

const PRIVATE_MODE_SEQUENCE = /\x1b\[\?([\d;]+)([hl])/g;

const decset = (mode: number): string => `\x1b[?${mode}h`;

export function firstAlternateScreenToggle(text: string): boolean | null {
  const toggle = Array.from(text.matchAll(PRIVATE_MODE_SEQUENCE)).find(([, params]) =>
    (params ?? "").split(";").some((param) => ALTERNATE_SCREEN_MODES.has(param)),
  );
  return toggle ? toggle[2] === "h" : null;
}

function startsOnAlternateScreen(modes: ReplayModes, replayText: string): boolean {
  const firstToggle = firstAlternateScreenToggle(replayText);
  return firstToggle === null ? modes.alternateScreen : !firstToggle;
}

export function modePreamble(modes: ReplayModes, replayText: string): string {
  const sequences = [
    startsOnAlternateScreen(modes, replayText) ? decset(1049) : "",
    modes.mouseTrackingMode === "none" ? "" : decset(MOUSE_TRACKING_DECSET[modes.mouseTrackingMode]),
    modes.sgrMouse ? decset(1006) : "",
    modes.applicationCursorKeys ? decset(1) : "",
    modes.applicationKeypad ? "\x1b=" : "",
    modes.bracketedPaste ? decset(2004) : "",
    modes.sendFocus ? decset(1004) : "",
    modes.cursorVisible ? "" : "\x1b[?25l",
  ];
  return sequences.join("");
}

export function replayWithModes(chunks: readonly string[], modes: ReplayModes | null): string[] {
  if (!modes) return [...chunks];
  const preamble = modePreamble(modes, chunks.join(""));
  return preamble ? [preamble, ...chunks] : [...chunks];
}
