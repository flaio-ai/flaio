/**
 * Decides which React build the CLI runs, and keeps that decision from leaking
 * into child processes.
 *
 * React and react-reconciler choose between their development and production
 * builds once, when they are first loaded, by reading NODE_ENV. The development
 * build records a performance.measure() entry per component render, which Node
 * never frees — so the released CLI must always load the production build,
 * whatever NODE_ENV the user's shell exports.
 *
 * This module has no imports on purpose: the entry point imports it first, so
 * it runs before anything that could pull in React.
 */

/** NODE_ENV as the user's environment had it, before the CLI touched it. */
export const originalNodeEnv: string | undefined = process.env.NODE_ENV;

/**
 * The NODE_ENV to load React under. A compiled build always gets "production".
 * Only a run straight from source (tsx) may opt into another value, and only
 * by setting NODE_ENV explicitly.
 */
export function resolveNodeEnv(original: string | undefined, runningFromSource: boolean): string {
  if (runningFromSource && original) return original;
  return "production";
}

const runningFromSource = /\.tsx?$/.test(new URL(import.meta.url).pathname);
process.env.NODE_ENV = resolveNodeEnv(originalNodeEnv, runningFromSource);

/**
 * Put NODE_ENV back the way the user had it. Call once React has been loaded:
 * agents spawned by the CLI inherit process.env, and a NODE_ENV=production
 * they did not ask for changes how tools such as npm behave.
 */
export function restoreNodeEnv(): void {
  if (originalNodeEnv === undefined) {
    delete process.env.NODE_ENV;
  } else {
    process.env.NODE_ENV = originalNodeEnv;
  }
}
