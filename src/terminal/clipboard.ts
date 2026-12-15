import { spawn } from "node:child_process";

/** OSC 52: ask the terminal emulator itself to put text on the clipboard. */
export function osc52(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`;
}

function clipboardCommand(): [string, string[]] | null {
  // Over SSH the local tools would fill the remote machine's clipboard
  if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return null;
  if (process.platform === "darwin") return ["pbcopy", []];
  if (process.platform === "win32") return ["clip", []];
  if (process.env.WAYLAND_DISPLAY) return ["wl-copy", []];
  if (process.env.DISPLAY) return ["xclip", ["-selection", "clipboard"]];
  return null;
}

/**
 * Copy text to the system clipboard: with the platform's own tool where there
 * is one, otherwise (or when that fails) through the terminal with OSC 52.
 */
export function copyToClipboard(
  text: string,
  writeToTerminal: (data: string) => void = (data) => process.stdout.write(data),
): void {
  const viaTerminal = () => writeToTerminal(osc52(text));
  const command = clipboardCommand();
  if (!command) {
    viaTerminal();
    return;
  }
  try {
    const child = spawn(command[0], command[1], { stdio: ["pipe", "ignore", "ignore"] });
    let fellBack = false;
    const fallBack = () => {
      if (fellBack) return;
      fellBack = true;
      viaTerminal();
    };
    child.on("error", fallBack);
    child.on("exit", (code) => {
      if (code !== 0) fallBack();
    });
    child.stdin.on("error", () => {});
    child.stdin.end(text);
  } catch {
    viaTerminal();
  }
}
