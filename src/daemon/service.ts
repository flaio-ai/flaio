// ---------------------------------------------------------------------------
// The daemon as a per-user service: a launchd agent on macOS, a systemd user
// unit on Linux. Files live under the user's HOME; the service manager is
// driven through an injected command runner (tests never touch launchctl or
// systemctl).
// ---------------------------------------------------------------------------

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CommandResult, FlaioCommand, RunCommand } from "./global-setup.js";
import { reloadLaunchdAgent } from "./launchd-reload.js";
import { launchdState, serviceStartWarnings, settleServiceState, systemdState } from "./service-health.js";

export const LAUNCHD_LABEL = "ai.flaio.daemon";
export const SYSTEMD_UNIT = "flaio-daemon.service";

export type ServicePlatform = "launchd" | "systemd" | "unsupported";

export function servicePlatform(platform: NodeJS.Platform = process.platform): ServicePlatform {
  if (platform === "darwin") return "launchd";
  if (platform === "linux") return "systemd";
  return "unsupported";
}

export interface ServiceContext {
  home: string;
  flaio: FlaioCommand;
  /** PATH for the service: launchd starts agents with a minimal one, and the daemon runs git and claude. */
  pathEnv: string;
  uid: number;
  run: RunCommand;
  /** Pause between service state reads (instant when absent). */
  wait?: (ms: number) => Promise<void>;
}

export function serviceFilePath(platform: ServicePlatform, home: string): string | null {
  if (platform === "launchd") return path.join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  if (platform === "systemd") return path.join(home, ".config", "systemd", "user", SYSTEMD_UNIT);
  return null;
}

export function daemonLogPath(home: string): string {
  return path.join(home, ".config", "flaio", "logs", "daemon.log");
}

function xml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function launchdPlist(ctx: Pick<ServiceContext, "home" | "flaio" | "pathEnv">): string {
  const args = [ctx.flaio.command, ...ctx.flaio.args, "daemon"].map((a) => `    <string>${xml(a)}</string>`).join("\n");
  const log = xml(daemonLogPath(ctx.home));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(ctx.pathEnv)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${log}</string>
  <key>StandardErrorPath</key>
  <string>${log}</string>
</dict>
</plist>
`;
}

function systemdQuote(arg: string): string {
  return /^[A-Za-z0-9_./:=+-]+$/.test(arg) ? arg : `"${arg.replace(/(["\\])/g, "\\$1")}"`;
}

export function systemdUnit(ctx: Pick<ServiceContext, "flaio" | "pathEnv">): string {
  const exec = [ctx.flaio.command, ...ctx.flaio.args, "daemon"].map(systemdQuote).join(" ");
  return `[Unit]
Description=Flaio observed-sessions daemon
After=network-online.target

[Service]
ExecStart=${exec}
Environment=${systemdQuote(`PATH=${ctx.pathEnv}`)}
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`;
}

/** Whether a service file starts the flaio CLI script `script` (its exact entry in the file). */
export function serviceRunsScript(platform: ServicePlatform, fileText: string, script: string): boolean {
  if (platform === "launchd") return fileText.includes(`<string>${xml(script)}</string>`);
  if (platform === "systemd") return fileText.split("\n").some((l) => l.startsWith("ExecStart=") && l.split(" ").includes(systemdQuote(script)));
  return false;
}

export interface ServiceResult {
  platform: ServicePlatform;
  filePath: string | null;
  /** Problems starting or stopping the service; the files are still written or removed. */
  warnings: string[];
}

/** A warning for a failed service command; none when it succeeded. */
export function commandFailure(label: string, result: CommandResult): string[] {
  if (result.code === 0) return [];
  const output = (result.stderr || result.stdout).trim();
  const detail = output || (result.code === 127 ? "command not found" : `exit ${result.code}`);
  return [`${label} failed: ${detail}`];
}

function waitOf(ctx: Pick<ServiceContext, "wait">): (ms: number) => Promise<void> {
  return ctx.wait ?? (() => Promise.resolve());
}

async function startLaunchdService(ctx: ServiceContext, filePath: string): Promise<string[]> {
  await fs.writeFile(filePath, launchdPlist(ctx), { mode: 0o644 });
  const domain = `gui/${ctx.uid}`;
  const bootstrap = await reloadLaunchdAgent(ctx.run, { domain, label: LAUNCHD_LABEL, plistPath: filePath }, waitOf(ctx));
  if (bootstrap.code !== 0) return commandFailure("launchctl bootstrap", bootstrap);
  const read = () => ctx.run("launchctl", ["print", `${domain}/${LAUNCHD_LABEL}`]).then((r) => launchdState(r.stdout));
  return serviceStartWarnings(await settleServiceState(read, waitOf(ctx)), daemonLogPath(ctx.home));
}

async function startSystemdService(ctx: ServiceContext, filePath: string): Promise<string[]> {
  await fs.writeFile(filePath, systemdUnit(ctx), { mode: 0o644 });
  const reload = await ctx.run("systemctl", ["--user", "daemon-reload"]);
  const enable = await ctx.run("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT]);
  if (enable.code === 0) await ctx.run("systemctl", ["--user", "restart", SYSTEMD_UNIT]).catch(() => null);
  const failures = [...commandFailure("systemctl daemon-reload", reload), ...commandFailure("systemctl enable", enable)];
  if (failures.length > 0) return failures;
  const read = () => ctx.run("systemctl", ["--user", "show", "-p", "ActiveState,SubState,ExecMainStatus", SYSTEMD_UNIT]).then((r) => systemdState(r.stdout));
  return serviceStartWarnings(await settleServiceState(read, waitOf(ctx)), "journalctl --user -u " + SYSTEMD_UNIT);
}

/** Write the service file and (re)start the service. */
export async function installService(ctx: ServiceContext, platform = servicePlatform()): Promise<ServiceResult> {
  const filePath = serviceFilePath(platform, ctx.home);
  if (!filePath) return { platform, filePath, warnings: [`No user service manager supported on ${os.platform()}: run \`flaio daemon\` yourself.`] };
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.mkdir(path.dirname(daemonLogPath(ctx.home)), { recursive: true });
  const warnings =
    platform === "launchd" ? await startLaunchdService(ctx, filePath) : await startSystemdService(ctx, filePath);
  return { platform, filePath, warnings };
}

/** Stop the service and remove its file. */
export async function uninstallService(ctx: Pick<ServiceContext, "home" | "uid" | "run">, platform = servicePlatform()): Promise<ServiceResult> {
  const filePath = serviceFilePath(platform, ctx.home);
  const warnings: string[] = [];
  if (!filePath) return { platform, filePath, warnings };
  if (platform === "launchd") {
    await ctx.run("launchctl", ["bootout", `gui/${ctx.uid}/${LAUNCHD_LABEL}`]).catch(() => null);
  } else {
    await ctx.run("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT]).catch(() => null);
  }
  await fs.rm(filePath, { force: true });
  if (platform === "systemd") await ctx.run("systemctl", ["--user", "daemon-reload"]).catch(() => null);
  return { platform, filePath, warnings };
}
