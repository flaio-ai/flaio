// ---------------------------------------------------------------------------
// Typing text into an agent session's terminal.
//
// Same approach as the connector prompt bridge (wirePromptBridge in
// src/store/connector-store.ts): write the text, then press Enter as a
// separate write a moment later so the agent's input handler commits the text
// before it is submitted.
// ---------------------------------------------------------------------------

/** The part of an AgentSession this module needs. */
export interface Typable {
  write(data: string): void;
}

/** Delay between the text and the Enter key, as in wirePromptBridge. */
export const SUBMIT_DELAY_MS = 100;
/**
 * Delay before Enter after a multi-line paste. Claude Code shows a pasted
 * block in its input box about 25ms after the paste ends (measured with
 * 2.1.340); the margin is for slower machines and other agent CLIs.
 */
export const PASTE_SUBMIT_DELAY_MS = 300;

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/**
 * Make text safe to type: line endings become "\n", tabs become spaces and
 * every other control character (ESC, Ctrl+C, backspace, …) is removed, so
 * typed text can never act as a key press or an escape sequence.
 */
export function sanitizeTypedText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "")
    .replace(/\n+$/, "");
}

/**
 * The bytes written for `text` (already sanitized). A single line is typed as
 * is. Several lines are sent as one bracketed paste with CR line breaks, the
 * way a terminal emulator pastes: agent TUIs take that as one multi-line
 * input instead of submitting at the first line break.
 */
export function encodeTypedText(text: string): string {
  if (!text.includes("\n")) return text;
  return `${PASTE_START}${text.replace(/\n/g, "\r")}${PASTE_END}`;
}

export interface TypeOptions {
  /** Press Enter after the text. */
  submit: boolean;
  /** Checked right before Enter is pressed; return false to leave the text unsubmitted. */
  maySubmit?: () => boolean;
  delayMs?: number;
}

/**
 * Type `text` into the session. Resolves to "submitted", "typed" (no Enter
 * asked for), "held" (Enter withheld by `maySubmit`) or "empty" (nothing left
 * after sanitizing).
 */
export async function typeIntoSession(
  session: Typable,
  text: string,
  options: TypeOptions,
): Promise<"submitted" | "typed" | "held" | "empty"> {
  const clean = sanitizeTypedText(text);
  if (!clean) return "empty";
  session.write(encodeTypedText(clean));
  if (!options.submit) return "typed";
  const delayMs = options.delayMs ?? (clean.includes("\n") ? PASTE_SUBMIT_DELAY_MS : SUBMIT_DELAY_MS);
  await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  if (options.maySubmit && !options.maySubmit()) return "held";
  session.write("\r");
  return "submitted";
}
