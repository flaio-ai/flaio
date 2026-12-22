import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isDeniedPath, openSnapshot, repositoryAt } from "./code.js";
import { git, repository, SECRET } from "./test-utils/repository.js";

const snapshot = async () => {
  const { root } = repository();
  return { root, code: await openSnapshot((await repositoryAt(root))!) };
};

describe("reading code", () => {
  it("names the repository and commit of a GitHub checkout only", async () => {
    const { root } = repository("https://github.com/Acme/Shop");
    await expect(repositoryAt(root)).resolves.toMatchObject({
      repoFullName: "Acme/Shop",
      commitSha: git(root, "rev-parse", "HEAD"),
    });
    await expect(repositoryAt(repository("git@gitlab.com:acme/shop.git").root)).resolves.toBeNull();
  });

  it("reads committed content, numbered and without secrets, and remembers the lines", async () => {
    const { root, code } = await snapshot();
    fs.writeFileSync(path.join(root, "src/total.ts"), "uncommitted");
    const text = await code.read("src/total.ts", 1, 3);
    expect(text).toContain("2:   lines.reduce");
    expect(text).not.toContain(SECRET);
    expect(code.wasRead("src/total.ts", 2)).toBe(true);
    expect(code.wasRead("src/total.ts", 40)).toBe(false);
  });

  it.each([".env", "config/.env.production", "hosts-link", "../outside", "/etc/passwd", "src/../.env", ".git/config"])(
    "refuses %s",
    async (file) => {
      const { code } = await snapshot();
      await expect(code.read(file, 1, 5)).rejects.toThrow("isn't readable");
    },
  );

  it("searches the commit without reaching hidden files or running anything", async () => {
    const { root, code } = await snapshot();
    const marker = path.join(root, "ran");
    git(root, "config", "diff.evil.textconv", `touch ${marker}`);
    fs.writeFileSync(path.join(root, ".git/info/attributes"), "*.ts diff=evil\n");
    git(root, "config", "core.fsmonitor", `touch ${marker}`);
    await expect(code.search("reduce")).resolves.toContain("src/total.ts:2:");
    await expect(code.search("ENV_VALUE")).resolves.toBe("No matches.");
    await expect(code.search(SECRET.slice(0, 12))).resolves.not.toContain(SECRET);
    await expect(code.search("--output=x")).resolves.toBe("No matches.");
    await code.read("src/total.ts", 1, 1);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("removes a secret spanning lines from reads and searches without moving line numbers", async () => {
    const { root } = repository();
    const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
    fs.writeFileSync(path.join(root, "src/fixture.ts"), `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\nconst after = 1;\n`);
    git(root, "add", "src/fixture.ts");
    git(root, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "fixture");
    const code = await openSnapshot((await repositoryAt(root))!);
    await expect(code.search(body.slice(0, 10))).resolves.toBe("No matches.");
    await expect(code.search("after")).resolves.toBe("src/fixture.ts:4: const after = 1;");
    const text = await code.read("src/fixture.ts", 1, 10);
    expect(text).not.toContain("MIIE");
    expect(text).toContain("4: const after = 1;");
  });

  it.each([".env", "a/.env.local", "prod.env", "key.pem", "deploy/id_rsa", ".npmrc", "secrets.yaml", ".claude/settings.json"])(
    "treats %s as secret",
    (file) => expect(isDeniedPath(file)).toBe(true),
  );
});
