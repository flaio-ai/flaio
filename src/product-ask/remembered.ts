import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getConfigDir } from "../config/config.js";
import { relayEndpoint } from "../relay/endpoints.js";
import { getCurrentUid } from "../relay/relay-auth.js";
import { settingsStore } from "../store/settings-store.js";

export const REMEMBERED_FOR_MS = 7 * 24 * 60 * 60_000;
const FILE_NAME = "product-ask.json";

const Answers = z.record(z.string(), z.object({ available: z.boolean(), at: z.number() }));
type Answers = z.infer<typeof Answers>;

export interface RememberedAnswer {
  read: () => boolean | null;
  write: (available: boolean) => void;
}

export interface RememberedDeps {
  file?: () => string;
  scope?: () => { relayUrl: string; uid: string } | null;
  now?: () => number;
}

function currentScope(): { relayUrl: string; uid: string } | null {
  const uid = getCurrentUid();
  return uid ? { relayUrl: relayEndpoint(settingsStore.getState().config.relay.relayUrl), uid } : null;
}

function stored(file: string): Answers {
  try {
    const parsed = Answers.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

function save(file: string, answers: Answers): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(answers), { mode: 0o600 });
  } catch {
    return;
  }
}

export function rememberedAnswer(deps: RememberedDeps = {}): RememberedAnswer {
  const file = deps.file ?? (() => path.join(getConfigDir(), FILE_NAME));
  const scope = deps.scope ?? currentScope;
  const now = deps.now ?? Date.now;
  const fresh = (at: number): boolean => at <= now() && now() - at <= REMEMBERED_FOR_MS;
  const keyNow = (): string | null => {
    const current = scope();
    return current ? createHash("sha256").update(`${current.relayUrl}\n${current.uid}`).digest("hex") : null;
  };
  return {
    read: () => {
      const key = keyNow();
      const entry = key ? stored(file())[key] : undefined;
      return entry && fresh(entry.at) ? entry.available : null;
    },
    write: (available) => {
      const key = keyNow();
      if (!key) return;
      const kept = Object.entries(stored(file())).filter(([, entry]) => fresh(entry.at));
      save(file(), { ...Object.fromEntries(kept), [key]: { available, at: now() } });
    },
  };
}
