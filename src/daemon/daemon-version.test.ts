// The version check over a real socket: a daemon that answers, one that
// predates the request (drops the connection), and none at all.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { queryDaemonVersion } from "./daemon-freshness.js";
import { DaemonSocketServer } from "./socket-server.js";

let root: string;
let sock: string;
const servers: Array<{ stop(): Promise<void> }> = [];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "fv-"));
  sock = path.join(root, "run", "d.sock");
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
  fs.rmSync(root, { recursive: true, force: true });
});

async function startServer(version?: string): Promise<void> {
  const server = new DaemonSocketServer({ socketPath: sock, onRequest: () => {}, ...(version ? { version } : {}) });
  await server.start();
  servers.push(server);
}

describe("queryDaemonVersion", () => {
  it("reports none when nobody listens", async () => {
    expect(await queryDaemonVersion(sock, 500)).toEqual({ state: "none" });
  });

  it("reads the version a daemon answers with", async () => {
    await startServer("1.8.1");
    expect(await queryDaemonVersion(sock, 1000)).toEqual({ state: "version", version: "1.8.1" });
  });

  it("reports unknown for a daemon that drops the request without a reply", async () => {
    await startServer();
    expect(await queryDaemonVersion(sock, 1000)).toEqual({ state: "unknown" });
  });

  it("reports unknown for a daemon that accepts and stays silent until the timeout", async () => {
    fs.mkdirSync(path.dirname(sock), { recursive: true });
    const silent = net.createServer((c) => c.resume());
    await new Promise<void>((resolve) => silent.listen(sock, resolve));
    servers.push({ stop: () => new Promise<void>((resolve) => silent.close(() => resolve())) });
    expect(await queryDaemonVersion(sock, 200)).toEqual({ state: "unknown" });
  });
});

describe("DaemonSocketServer version request", () => {
  it("replies with the version and the daemon's pid", async () => {
    await startServer("2.0.0");
    const line = await new Promise<string>((resolve, reject) => {
      const conn = net.createConnection(sock);
      conn.on("connect", () => conn.write(JSON.stringify({ v: 1, type: "daemon_version" }) + "\n"));
      conn.on("data", (d) => resolve(d.toString().trim()));
      conn.on("error", reject);
    });
    expect(JSON.parse(line)).toEqual({ v: 1, type: "daemon_version", version: "2.0.0", pid: process.pid });
  });
});
