import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

export function repository(remote = "git@github.com:acme/shop.git"): { root: string; bare: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flaio-repo-")));
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "flaio-bare-"));
  git(bare, "init", "--bare", "-q");
  git(root, "init", "-q");
  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  write(
    "src/total.ts",
    `export const total = (lines) =>\n  lines.reduce((sum, line) => sum + line.product.price, 0);\nconst key = "${SECRET}";\n`,
  );
  write("config/.env.production", "TRACKED_ENV_VALUE=1\n");
  fs.symlinkSync("/etc/hosts", path.join(root, "hosts-link"));
  git(root, "add", "-A");
  git(root, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
  git(root, "remote", "add", "origin", bare);
  git(root, "push", "-q", "origin", "HEAD:main");
  git(root, "remote", "set-url", "origin", remote);
  write(".env", "UNTRACKED_ENV_VALUE=1\n");
  return { root, bare };
}
