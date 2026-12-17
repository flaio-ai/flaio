// TeamWatch.safeOutput: a teammate's terminal stream, filtered per watch with
// the unfinished tail of one chunk judged together with the next.

import { describe, expect, it } from "vitest";
import { TeamWatch } from "./team-watch.js";
import { teamSession } from "./team-fixtures.js";

const hasEscape = (text: string) => /[\x1b\x9b\x9d]/.test(text);

describe("TeamWatch.safeOutput", () => {
  it("drops a clipboard write cut between two chunks and keeps the text around it", () => {
    const watch = new TeamWatch(teamSession("s1"));
    expect(watch.safeOutput("a\x1b]52;c;QU")).toBe("a");
    expect(watch.safeOutput("JD\x07b")).toBe("b");
  });

  it("keeps colours split across chunks", () => {
    const watch = new TeamWatch(teamSession("s1"));
    expect(watch.safeOutput("\x1b[3")).toBe("");
    expect(watch.safeOutput("1mred")).toBe("\x1b[31mred");
  });

  it("never lets a stray ESC from one chunk join the next into a reset or a report", () => {
    const watch = new TeamWatch(teamSession("s1"));
    const drawn = [watch.safeOutput("x\x1b"), watch.safeOutput("\x1b[6n"), watch.safeOutput("c")].join("");
    expect(drawn).toBe("xc");
    expect(hasEscape(drawn)).toBe(false);
  });

  it("keeps a separate carry per watch", () => {
    const one = new TeamWatch(teamSession("s1"));
    const two = new TeamWatch(teamSession("s1"));
    expect(one.safeOutput("\x1b[")).toBe("");
    expect(two.safeOutput("2Jok")).toBe("2Jok");
  });
});
