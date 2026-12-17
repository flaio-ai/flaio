// ---------------------------------------------------------------------------
// Recognising the hook commands Flaio (and its earlier names, agent-manager
// and code-relay) wrote into Claude settings. Anything not recognised is the
// user's and is never touched. Pure: the package.json lookup for legacy hooks
// in folders with another name happens at the I/O edge (hooks/install.ts).
// ---------------------------------------------------------------------------

const FLAIO_SCRIPT_RE = /(?:^|[\s"'/])(?:relay-hook\.sh|relay-hook-rpc\.mjs)(?:["'\s]|$)/;
const FLAIO_DIR_RE = /[/\\]\.config[/\\](?:flaio|code-relay)[/\\]hooks[/\\]/;

/**
 * The exact command every per-app installer that ever shipped wrote
 * (`npx tsx ${resolve(__dirname, "<hook>.ts")}`, __dirname being
 * `<checkout or package>/src/hooks` or `…/dist/hooks`).
 */
const LEGACY_NPX_HOOK_RE = /^npx tsx (\/.+\/hooks\/(?:hook|post-tool-hook|notification-hook|stop-hook)\.ts)$/;

/** The first installer (`node <abs>/src/<hook>.js`), recognised by these markers inside a Flaio-named path. */
const LEGACY_MARKERS = ["src/hook.js", "src/stop-hook.js", "src/post-tool-hook.js"];

const FLAIO_NAME_RE = /flaio|code-relay|agent-manager/i;

/** Package names Flaio shipped under: a legacy hook script inside one of them is Flaio's. */
export const FLAIO_PACKAGE_NAMES: ReadonlySet<string> = new Set(["agent-manager", "code-relay", "flaio", "flaio-cli"]);

/** The script path of a command in the exact legacy `npx tsx <abs>/hooks/<hook>.ts` format, or null. */
export function legacyNpxHookScript(command: string): string | null {
  return LEGACY_NPX_HOOK_RE.exec(command.trim())?.[1] ?? null;
}

/**
 * True for a legacy per-app hook whose path names Flaio (any case). Legacy
 * commands in folders with another name are decided by their package.json,
 * see `removeLegacyHooks`.
 */
export function isLegacyFlaioHookCommand(command: string): boolean {
  const script = legacyNpxHookScript(command);
  if (script !== null) return FLAIO_NAME_RE.test(script);
  return LEGACY_MARKERS.some((m) => command.includes(m)) && FLAIO_NAME_RE.test(command);
}

/** True for a hook command Flaio (or code-relay) installed. Anything else is the user's and is left alone. */
export function isFlaioHookCommand(command: string): boolean {
  if (FLAIO_DIR_RE.test(command) && FLAIO_SCRIPT_RE.test(command)) return true;
  if (/relay-hook-rpc\.mjs/.test(command) && /flaio/.test(command)) return true;
  return isLegacyFlaioHookCommand(command);
}
