// ---------------------------------------------------------------------------
// Model provider access → agent session env (cloud runner only).
//
// The credential lives in runner memory. When the runner's environment names
// the provider's base URL (the image's OpenCode config reads it from there),
// the agent gets a loopback forwarder's address and a placeholder key, and the
// credential is in no env, argv or file. Without that variable the key reaches
// the agent process through the explicit env of its one PTY spawn, named in the
// pty-manager's allow marker; never argv, process.env or any file.
// ---------------------------------------------------------------------------

import type { JobSecrets, ModelProviderName } from "../contracts/agent-loop.js";
import { OPENCODE } from "../agents/drivers/opencode-driver.js";
import { ALLOW_SECRET_ENV_MARKER } from "../terminal/pty-manager.js";
import { startCredentialForwarder } from "./credential-forwarder.js";

type ProviderSecrets = Pick<JobSecrets, "provider" | "providerApiKey">;

/** Base URL variable per provider, exported by the runner image's entrypoint. */
export const PROVIDER_BASE_URL_ENV: Record<ModelProviderName, string> = {
  anthropic: "FLAIO_ANTHROPIC_BASE_URL",
  openrouter: "FLAIO_OPENROUTER_BASE_URL",
  openai: "FLAIO_OPENAI_BASE_URL",
};

/** What the agent has as its provider key when the forwarder holds the real one. */
export const FORWARDED_KEY_PLACEHOLDER = "flaio-forwarded";

export interface ProviderAccess {
  /** Env the agent session needs to reach the model provider. */
  env: Record<string, string>;
  /** End the access (the forwarder stops). */
  close(): void;
}

export function providerSessionEnv(secrets: ProviderSecrets): Record<string, string> {
  const spec = OPENCODE.providers[secrets.provider];
  if (!spec) throw new Error(`Unsupported model provider "${String(secrets.provider)}"`);
  return {
    [spec.keyEnv]: secrets.providerApiKey,
    [ALLOW_SECRET_ENV_MARKER]: spec.keyEnv,
  };
}

function providerAuthHeaders({ provider, providerApiKey }: ProviderSecrets): Record<string, string> {
  return provider === "anthropic" ? { "x-api-key": providerApiKey } : { authorization: `Bearer ${providerApiKey}` };
}

/**
 * Rejects when the forwarder cannot start. The caller must then fail the job:
 * falling back to the key in the env would undo what the image asked for.
 */
export async function openProviderAccess(
  secrets: ProviderSecrets,
  runnerEnv: NodeJS.ProcessEnv = process.env,
): Promise<ProviderAccess> {
  const baseUrlEnv = PROVIDER_BASE_URL_ENV[secrets.provider];
  const baseUrl = runnerEnv[baseUrlEnv]?.trim();
  if (!baseUrl) return { env: providerSessionEnv(secrets), close: () => {} };
  const forwarder = await startCredentialForwarder({ baseUrl, authHeaders: providerAuthHeaders(secrets) });
  return {
    env: {
      ...providerSessionEnv({ provider: secrets.provider, providerApiKey: FORWARDED_KEY_PLACEHOLDER }),
      [baseUrlEnv]: forwarder.url,
    },
    close: forwarder.close,
  };
}
