import type { RenderOptions } from "ink";

/** How Flaio's full-screen TUI is rendered. */
export const TUI_RENDER_OPTIONS = {
  exitOnCtrlC: false,
  // Ink repaints at most this often. Terminal content is already capped at
  // 30 updates a second by ScreenBuffer; at 15 here only ~11 frames a second
  // reached the screen and scrolling looked stepped. 60 lets all 30 through
  // for about 2% more CPU while output is streaming, and nothing when idle.
  maxFps: 60,
  // Write only the rows that changed. Ink's default erases and redraws every
  // row of the frame on every update: for a full-screen app that is the whole
  // screen up to 30 times a second while an agent prints (measured at about
  // 150 KB/s written for 0.3 KB/s of agent output), and terminals that paint
  // between the erase and the redraw show it as flashing.
  incrementalRendering: true,
  // Ask terminals that speak the kitty keyboard protocol to use it, so keys a
  // legacy terminal drops reach Flaio (Warp sends Cmd+Backspace as a plain
  // Backspace otherwise). Ink parses these keys for the shortcuts; the agents
  // get legacy bytes back from toLegacyKeys in use-raw-input.
  kittyKeyboard: { mode: "auto", flags: ["disambiguateEscapeCodes"] },
} satisfies RenderOptions;
