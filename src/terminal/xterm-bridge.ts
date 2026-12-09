import xtermHeadless from "@xterm/headless";
const { Terminal } = xtermHeadless;

export interface Cell {
  char: string;
  fg: string | undefined;
  bg: string | undefined;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  dim: boolean;
  inverse: boolean;
  strikethrough: boolean;
}

export type CellGrid = Cell[][];

/** Terminal modes the hosted program has set, which decide how input is routed to it. */
export interface TerminalModes {
  /** The program is on the alternate screen, which has no scrollback. */
  alternateScreen: boolean;
  /** The program asked for mouse reports (DECSET 9/1000/1002/1003). */
  mouseTracking: boolean;
  /** The program asked for SGR-encoded mouse reports (DECSET 1006). */
  sgrMouse: boolean;
  /** Arrow keys are sent as SS3 (ESC O A) instead of CSI (ESC [ A). */
  applicationCursorKeys: boolean;
}

// DEC private modes tracked here because xterm's public API does not expose them
const DECTCEM = 25; // cursor visible
const SGR_MOUSE = 1006;

// Bit masks for packed fg integer
const FG_CM_MASK = 0x3000000; // bits 24-25: color mode
const FG_CM_SHIFT = 24;
const FG_BOLD = 0x8000000; // bit 27
const FG_HAS_EXTENDED = 0x10000000; // bit 28
const FG_BLINK = 0x20000000; // bit 29
const FG_INVERSE = 0x4000000; // bit 26
const FG_STRIKETHROUGH = 0x80000000; // bit 31

// Bit masks for packed bg integer
const BG_CM_MASK = 0x3000000; // bits 24-25: color mode
const BG_CM_SHIFT = 24;
const BG_ITALIC = 0x4000000; // bit 26
const BG_DIM = 0x8000000; // bit 27
const BG_HAS_EXTENDED = 0x10000000; // bit 28

// Color modes
const CM_DEFAULT = 0;
const CM_P16 = 1;
const CM_P256 = 2;
const CM_RGB = 3;

// Standard 16 ANSI colors (normal + bright)
const ANSI_16: string[] = [
  "#000000", "#cd0000", "#00cd00", "#cdcd00",
  "#0000ee", "#cd00cd", "#00cdcd", "#e5e5e5",
  "#7f7f7f", "#ff0000", "#00ff00", "#ffff00",
  "#5c5cff", "#ff00ff", "#00ffff", "#ffffff",
];

function color256ToHex(index: number): string {
  if (index < 16) return ANSI_16[index] ?? "";

  if (index < 232) {
    // 6x6x6 color cube (indices 16-231)
    const i = index - 16;
    const r = Math.floor(i / 36);
    const g = Math.floor((i % 36) / 6);
    const b = i % 6;
    const toVal = (c: number) => (c === 0 ? 0 : 55 + c * 40);
    return `#${toVal(r).toString(16).padStart(2, "0")}${toVal(g).toString(16).padStart(2, "0")}${toVal(b).toString(16).padStart(2, "0")}`;
  }

  // Grayscale (indices 232-255)
  const v = 8 + (index - 232) * 10;
  const h = v.toString(16).padStart(2, "0");
  return `#${h}${h}${h}`;
}

function extractColor(packed: number, cmMask: number, cmShift: number): string | undefined {
  const mode = (packed & cmMask) >> cmShift;
  switch (mode) {
    case CM_DEFAULT:
      return undefined;
    case CM_P16: {
      const index = packed & 0xff;
      return ANSI_16[index] ?? undefined;
    }
    case CM_P256: {
      const index = packed & 0xff;
      return color256ToHex(index);
    }
    case CM_RGB: {
      const r = (packed >> 16) & 0xff;
      const g = (packed >> 8) & 0xff;
      const b = packed & 0xff;
      return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
    }
    default:
      return undefined;
  }
}

export class XtermBridge {
  private terminal: InstanceType<typeof Terminal>;
  /** Bound _innerWrite if available — used to flush the write buffer synchronously. */
  private flushWriteBuffer: (() => void) | null;
  /** Pre-allocated grid buffer — reused across extractGrid calls to avoid GC pressure. */
  private gridBuffer: CellGrid = [];
  private gridCols = 0;
  private gridRows = 0;
  /** DECTCEM state: false once the program hides its cursor with CSI ? 25 l. */
  private cursorShown = true;
  private sgrMouse = false;

  constructor(cols: number = 120, rows: number = 40, scrollback: number = 5_000) {
    this.terminal = new Terminal({
      cols,
      rows,
      allowProposedApi: true,
      scrollback,
    });

    // Resolve once at construction — if xterm internals change, we degrade gracefully.
    const wb = (this.terminal as any)?._core?._writeBuffer;
    this.flushWriteBuffer = typeof wb?._innerWrite === "function"
      ? wb._innerWrite.bind(wb)
      : null;

    // Observe the DEC private modes we need. Returning false leaves the
    // sequence to xterm's own handler.
    const trackModes = (enabled: boolean) => (params: (number | number[])[]): boolean => {
      for (const param of params) {
        if (param === DECTCEM) this.cursorShown = enabled;
        else if (param === SGR_MOUSE) this.sgrMouse = enabled;
      }
      return false;
    };
    this.terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, trackModes(true));
    this.terminal.parser.registerCsiHandler({ prefix: "?", final: "l" }, trackModes(false));
    // RIS (ESC c) resets every mode
    this.terminal.parser.registerEscHandler({ final: "c" }, () => {
      this.cursorShown = true;
      this.sgrMouse = false;
      return false;
    });

    this.allocateGrid(cols, rows);
  }

  private allocateGrid(cols: number, rows: number): void {
    this.gridBuffer = [];
    for (let y = 0; y < rows; y++) {
      const row: Cell[] = [];
      for (let x = 0; x < cols; x++) {
        row.push({ char: " ", fg: undefined, bg: undefined, bold: false, italic: false, underline: false, dim: false, inverse: false, strikethrough: false });
      }
      this.gridBuffer.push(row);
    }
    this.gridCols = cols;
    this.gridRows = rows;
  }

  write(data: string, callback?: () => void): void {
    this.terminal.write(data, callback);
  }

  /**
   * Write data and flush the write buffer synchronously if possible.
   * Returns true if the buffer was flushed (data is immediately readable),
   * false if it fell back to async (caller should use `write` with a callback).
   */
  writeSync(data: string): boolean {
    this.terminal.write(data);
    if (this.flushWriteBuffer) {
      this.flushWriteBuffer();
      return true;
    }
    return false;
  }

  resize(cols: number, rows: number): void {
    if (cols === this.terminal.cols && rows === this.terminal.rows) return;
    this.terminal.resize(cols, rows);
    this.allocateGrid(cols, rows);
  }

  extractGrid(): CellGrid {
    // Reallocate grid if dimensions drifted (e.g. resize called externally)
    if (this.gridCols !== this.terminal.cols || this.gridRows !== this.terminal.rows) {
      this.allocateGrid(this.terminal.cols, this.terminal.rows);
    }

    const buffer = this.terminal.buffer.active;

    for (let y = 0; y < this.terminal.rows; y++) {
      const line = buffer.getLine(y + buffer.viewportY);
      const row = this.gridBuffer[y];
      if (!row) continue;

      if (!line) {
        for (let x = 0; x < this.terminal.cols; x++) {
          const target = row[x];
          if (!target) continue;
          target.char = " ";
          target.fg = undefined;
          target.bg = undefined;
          target.bold = false;
          target.italic = false;
          target.underline = false;
          target.dim = false;
          target.inverse = false;
          target.strikethrough = false;
        }
        continue;
      }

      for (let x = 0; x < this.terminal.cols; x++) {
        const cell = line.getCell(x);
        const target = row[x];
        if (!target) continue;

        if (!cell) {
          target.char = " ";
          target.fg = undefined;
          target.bg = undefined;
          target.bold = false;
          target.italic = false;
          target.underline = false;
          target.dim = false;
          target.inverse = false;
          target.strikethrough = false;
          continue;
        }

        const fgPacked = (cell as any).fg as number;
        const bgPacked = (cell as any).bg as number;
        const ext = (cell as any).extended;
        const extVal: number = ext?._ext ?? 0;

        // The second column of a double-width character is a zero-width cell:
        // it contributes no text, so a row's text stays as wide as its columns.
        target.char = cell.getWidth() === 0 ? "" : cell.getChars() || " ";
        target.fg = extractColor(fgPacked, FG_CM_MASK, FG_CM_SHIFT);
        target.bg = extractColor(bgPacked, BG_CM_MASK, BG_CM_SHIFT);
        target.bold = (fgPacked & FG_BOLD) !== 0;
        target.inverse = (fgPacked & FG_INVERSE) !== 0;
        target.strikethrough = (fgPacked & FG_STRIKETHROUGH) !== 0;
        target.italic = (bgPacked & BG_ITALIC) !== 0;
        target.dim = (bgPacked & BG_DIM) !== 0;
        target.underline = ((extVal >> 26) & 0x7) > 0;
      }
    }

    return this.gridBuffer;
  }

  get cursorX(): number {
    return this.terminal.buffer.active.cursorX;
  }

  get cursorY(): number {
    return this.terminal.buffer.active.cursorY;
  }

  /** Whether the program wants its cursor shown (DECTCEM). */
  get cursorVisible(): boolean {
    return this.cursorShown;
  }

  /** Whether the viewport is scrolled back into history, away from the live screen. */
  get isScrolledBack(): boolean {
    const buffer = this.terminal.buffer.active;
    return buffer.viewportY < buffer.baseY;
  }

  get modes(): TerminalModes {
    const modes = this.terminal.modes;
    return {
      alternateScreen: this.terminal.buffer.active.type === "alternate",
      mouseTracking: modes.mouseTrackingMode !== "none",
      sgrMouse: this.sgrMouse,
      applicationCursorKeys: modes.applicationCursorKeysMode,
    };
  }

  get cols(): number {
    return this.terminal.cols;
  }

  get rows(): number {
    return this.terminal.rows;
  }

  /**
   * Read plain text from the full scrollback + viewport buffer.
   * Returns an array of trimmed-end strings, one per line.
   */
  extractPlainText(maxLines?: number): string[] {
    const buffer = this.terminal.buffer.active;
    const totalLines = buffer.length;
    const start = maxLines ? Math.max(0, totalLines - maxLines) : 0;
    const lines: string[] = [];

    for (let i = start; i < totalLines; i++) {
      const line = buffer.getLine(i);
      lines.push(line ? line.translateToString(true) : "");
    }

    return lines;
  }

  scrollLines(count: number): void {
    this.terminal.scrollLines(count);
  }

  scrollToBottom(): void {
    this.terminal.scrollToBottom();
  }

  dispose(): void {
    this.terminal.dispose();
  }
}
