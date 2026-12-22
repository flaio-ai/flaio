const BASE_NAMES: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TERM",
  "LANG",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
]);

const PROVIDER_PREFIXES: readonly { flag: string | null; prefixes: readonly string[] }[] = [
  { flag: null, prefixes: ["LC_", "ANTHROPIC_"] },
  { flag: "CLAUDE_CODE_USE_BEDROCK", prefixes: ["AWS_"] },
  { flag: "CLAUDE_CODE_USE_VERTEX", prefixes: ["GOOGLE_", "CLOUD_ML_", "VERTEX_"] },
];

const HARDENING: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_SKIP_PROMPT_HISTORY: "1",
  DISABLE_AUTOUPDATER: "1",
};

export function confinedEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const prefixes = PROVIDER_PREFIXES.filter(({ flag }) => flag === null || base[flag]).flatMap((group) => group.prefixes);
  const kept = Object.entries(base).filter(
    ([name]) => BASE_NAMES.has(name) || prefixes.some((prefix) => name.startsWith(prefix)),
  );
  return { ...Object.fromEntries(kept), ...HARDENING };
}
