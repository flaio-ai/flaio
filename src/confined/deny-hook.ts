const allowed: ReadonlySet<string> = new Set(process.argv.slice(2));

function toolNameOf(input: string): string | null {
  try {
    const name: unknown = (JSON.parse(input) as { tool_name?: unknown }).tool_name;
    return typeof name === "string" ? name : null;
  } catch {
    return null;
  }
}

const deny = (): void => {
  process.stderr.write("This run may only use the tools Flaio gave it.\n", () => process.exit(2));
};

async function main(): Promise<void> {
  const chunks = await process.stdin.setEncoding("utf8").toArray();
  const name = toolNameOf(chunks.join(""));
  if (name === null || !allowed.has(name)) deny();
}

main().catch(deny);
