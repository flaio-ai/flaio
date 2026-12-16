import { describe, expect, it } from "vitest";
import type { NeedsYouItem } from "../relay/team/needs-you.js";
import { stripAnsi } from "../strip-ansi.js";
import type { PersonGroup } from "./team-rows.js";
import { clampSelection, selectionDown, selectionUp, teamFooterLine, teamHeaderLine, teamStatusLine } from "./team-view-frame.js";

const group = (rows: number): PersonGroup => ({ key: `g${rows}`, name: "G", you: false, rows: Array.from({ length: rows }, () => ({}) as PersonGroup["rows"][number]) });

describe("selection", () => {
  it("moves within the list and stops at both ends", () => {
    expect(selectionDown(0, 3)).toBe(1);
    expect(selectionDown(2, 3)).toBe(2);
    expect(selectionUp(2, 3)).toBe(1);
    expect(selectionUp(0, 3)).toBe(0);
    expect(selectionDown(9, 3)).toBe(2);
  });

  it("stays at zero for an empty list", () => {
    expect(selectionDown(0, 0)).toBe(0);
    expect(selectionUp(0, 0)).toBe(0);
    expect(clampSelection(5, 0)).toBe(0);
    expect(clampSelection(5, 3)).toBe(2);
  });
});

describe("team frame lines", () => {
  it("counts people with sessions and live sessions in the header", () => {
    const header = stripAnsi(teamHeaderLine("Acme", "live", [group(2), group(0), group(1)], 60));
    expect(header).toMatch(/^ Team · Acme\s+2 people · 3 live {3}● live $/);
    expect(stripAnsi(teamHeaderLine(null, "off", [group(1)], 40))).toMatch(/^ Team\s+1 person · 1 live {3}○ off $/);
  });

  it("shows an error or a rule under the header", () => {
    expect(stripAnsi(teamStatusLine("Not a member", 20)).trimEnd()).toBe(" Not a member");
    expect(stripAnsi(teamStatusLine(null, 5))).toBe("─────");
  });

  it("shows the reply being typed or the key hints in the footer", () => {
    const item = { owner: "Ben", sessionLabel: "api" } as NeedsYouItem;
    expect(stripAnsi(teamFooterLine({ kind: "reply", item, text: "yes" }, 80))).toMatch(/^ Reply to Ben's api: yes▌\s+enter send · esc cancel $/);
    expect(stripAnsi(teamFooterLine({ kind: "list" }, 100))).toMatch(/^ j\/k move .* esc back\s+Alt\+T $/);
  });
});
