import { describe, expect, it } from "vitest";
import { classifyToolIo, isWritingBashCommand } from "./tool-io.js";

describe("classifyToolIo", () => {
  it("treats editing tools as writes and lookups as reads", () => {
    ["Edit", "Write", "MultiEdit", "NotebookEdit"].forEach((tool) => expect(classifyToolIo(tool, {})).toBe("write"));
    ["Read", "Glob", "Grep", "LS", "NotebookRead"].forEach((tool) => expect(classifyToolIo(tool, {})).toBe("read"));
  });

  it("classifies Bash by its command", () => {
    expect(classifyToolIo("Bash", { command: "ls -la" })).toBe("read");
    expect(classifyToolIo("Bash", { command: "rm -rf dist" })).toBe("write");
  });

  it("returns null for unknown tools and a Bash call without a command", () => {
    expect(classifyToolIo("WebFetch", { url: "https://example.com" })).toBeNull();
    expect(classifyToolIo("mcp__flaio__report_progress", {})).toBeNull();
    expect(classifyToolIo("Bash", {})).toBeNull();
    expect(classifyToolIo("Bash", { command: 42 })).toBeNull();
  });
});

describe("isWritingBashCommand", () => {
  it.each([
    "echo hi > out.txt",
    "cat a >> log.txt",
    "npm test | tee result.log",
    "sed -i '' 's/a/b/' file.ts",
    "sed -ni 's/a/b/p' file.ts",
    "sed --in-place 's/a/b/' file.ts",
    "mv a b",
    "cp -r src dist",
    "rm file",
    "mkdir -p out",
    "touch marker",
    "patch -p1 < fix.diff",
    "git apply fix.diff",
    "git checkout -- file.ts",
    "git restore file.ts",
    "git commit -m 'msg'",
    "git -C repo commit -m x",
    "cd repo && git checkout main",
    "FOO=1 sudo rm x",
    "/bin/rm x",
  ])("write: %s", (command) => {
    expect(isWritingBashCommand(command)).toBe(true);
  });

  it.each([
    "ls -la",
    "cat file.ts",
    "grep -rn foo src",
    "npm test 2>&1",
    "npm test 2>/dev/null",
    "npm test > /dev/null",
    "sed -n '1,20p' file.ts",
    "git status",
    "git log --oneline -5",
    "git diff HEAD~1",
    "git -c core.pager=cat show HEAD",
    "echo 'a > b'",
    'echo "rm -rf /"',
    "node -e 'x => x'",
    "find . -name '*.ts'",
    "echo FLAIO-SPIKE-A-bash",
  ])("read: %s", (command) => {
    expect(isWritingBashCommand(command)).toBe(false);
  });
});
