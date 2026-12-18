import { describe, expect, it } from "vitest";
import { controlByte, parseModifiers, toLegacyKeys } from "./kitty-keys.js";

describe("toLegacyKeys", () => {
  it("turns Cmd+Backspace (what Warp sends with the protocol on) into Ctrl+U", () => {
    expect(toLegacyKeys("\x1b[127;9u")).toBe("\x15");
  });

  it("drops other Cmd keys, which legacy terminals never send", () => {
    expect(toLegacyKeys("\x1b[107;9u")).toBe(""); // Cmd+K
    expect(toLegacyKeys("\x1b[127;13u")).toBe(""); // Cmd+Ctrl+Backspace
  });

  it("turns Ctrl+letter back into its control byte, Flaio's shortcuts included", () => {
    expect(toLegacyKeys("\x1b[116;5u")).toBe("\x14"); // Ctrl+T
    expect(toLegacyKeys("\x1b[99;5u")).toBe("\x03"); // Ctrl+C
    expect(toLegacyKeys("\x1b[117;5u")).toBe("\x15"); // Ctrl+U
    expect(toLegacyKeys("\x1b[97;6u")).toBe("\x01"); // Ctrl+Shift+A
  });

  it("turns Alt+key into ESC + key, as Flaio's Alt shortcuts expect", () => {
    expect(toLegacyKeys("\x1b[49;3u")).toBe("\x1b1"); // Alt+1
    expect(toLegacyKeys("\x1b[97;3u")).toBe("\x1ba"); // Alt+A
    expect(toLegacyKeys("\x1b[97;4u")).toBe("\x1bA"); // Alt+Shift+A
    expect(toLegacyKeys("\x1b[99;7u")).toBe("\x1b\x03"); // Ctrl+Alt+C
  });

  it("turns the named keys back into their legacy bytes", () => {
    expect(toLegacyKeys("\x1b[27u")).toBe("\x1b"); // Escape
    expect(toLegacyKeys("\x1b[13u")).toBe("\r");
    expect(toLegacyKeys("\x1b[13;2u")).toBe("\x1b\r"); // Shift+Enter: new line
    expect(toLegacyKeys("\x1b[9;2u")).toBe("\x1b[Z"); // Shift+Tab
    expect(toLegacyKeys("\x1b[127;5u")).toBe("\x08"); // Ctrl+Backspace
    expect(toLegacyKeys("\x1b[127;3u")).toBe("\x1b\x7f"); // Alt+Backspace: delete word
  });

  it("reads keys that carry alternate codes, event types or text", () => {
    expect(toLegacyKeys("\x1b[97:65;5:1u")).toBe("\x01");
    expect(toLegacyKeys("\x1b[97;3;97u")).toBe("\x1ba");
  });

  it("converts every key in a chunk and leaves legacy input alone", () => {
    expect(toLegacyKeys("ab\x1b[116;5u\x1b[127;9ucd")).toBe("ab\x14\x15cd");
    expect(toLegacyKeys("hello\r\x1b[A\x1b[1;5C\x1b[5~\x7f")).toBe("hello\r\x1b[A\x1b[1;5C\x1b[5~\x7f");
  });

  it("removes the terminal's reply to the protocol query", () => {
    expect(toLegacyKeys("\x1b[?1u")).toBe("");
    expect(toLegacyKeys("x\x1b[?0uy")).toBe("xy");
  });

  it("drops keys that have no legacy bytes instead of throwing", () => {
    expect(toLegacyKeys("\x1b[57399u")).toBe(""); // keypad 0
    expect(toLegacyKeys("\x1b[99999999u")).toBe(""); // past the last codepoint
  });
});

describe("parseModifiers", () => {
  it("reads kitty's 1 + bit mask, and a missing field as no modifier", () => {
    expect(parseModifiers(undefined)).toEqual({ shift: false, alt: false, ctrl: false, super: false });
    expect(parseModifiers("9")).toEqual({ shift: false, alt: false, ctrl: false, super: true });
    expect(parseModifiers("6")).toEqual({ shift: true, alt: false, ctrl: true, super: false });
  });
});

describe("controlByte", () => {
  it("gives the legacy control byte, or null for keys that have none", () => {
    expect(controlByte("a")).toBe("\x01");
    expect(controlByte("[")).toBe("\x1b");
    expect(controlByte(" ")).toBe("\x00");
    expect(controlByte("?")).toBe("\x7f");
    expect(controlByte("1")).toBeNull();
  });
});
