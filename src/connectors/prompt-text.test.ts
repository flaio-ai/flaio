import { describe, expect, it } from "vitest";
import { connectorPromptText } from "./prompt-text.js";

describe("connectorPromptText", () => {
  it("removes escape sequences and control characters, keeping the words and line breaks", () => {
    expect(connectorPromptText("fix\x1b[2J the\x03 tests\x1b]52;c;QUJD\x07\r\nplease\x08")).toBe("fix the tests\nplease");
  });

  it("keeps ordinary text as it is", () => {
    expect(connectorPromptText("run npm test in /tmp/x")).toBe("run npm test in /tmp/x");
  });
});
