import { describe, expect, it } from "vitest";
import { toolSubject } from "./tool-subject.js";

describe("toolSubject", () => {
  it("uses the file path for file tools", () => {
    expect(toolSubject("Read", { file_path: "/repo/src/a.ts", limit: 20 })).toBe("/repo/src/a.ts");
    expect(toolSubject("NotebookEdit", { notebook_path: "/repo/n.ipynb" })).toBe("/repo/n.ipynb");
  });

  it("uses the pattern for searches and the first command line for Bash", () => {
    expect(toolSubject("Grep", { pattern: "FLAIO_EXECUTABLE", path: "/repo" })).toBe("FLAIO_EXECUTABLE");
    expect(toolSubject("Bash", { command: "\n  npm test\nnpm run lint", description: "Run tests" })).toBe("npm test");
  });

  it("shortens long subjects", () => {
    const subject = toolSubject("Bash", { command: `echo ${"x".repeat(300)}` });
    expect(subject?.length).toBe(120);
    expect(subject?.endsWith("…")).toBe(true);
  });

  it("strips terminal escapes and control characters from the subject", () => {
    expect(toolSubject("Bash", { command: "printf '\u001b[2J\u001b]0;pwned\u0007hi'\r" })).toBe("printf 'hi'");
    expect(toolSubject("Read", { file_path: "/repo/\u001b[31mred\u0007.ts" })).toBe("/repo/red.ts");
    expect(toolSubject("Bash", { command: "\u001b[2J" })).toBeNull();
  });

  it("returns null when nothing describes the call", () => {
    expect(toolSubject("TodoWrite", { todos: [] })).toBeNull();
    expect(toolSubject("Bash", { command: "   " })).toBeNull();
    expect(toolSubject("Read", { file_path: 7 })).toBeNull();
  });
});
