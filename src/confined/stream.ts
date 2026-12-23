import { isSupportedVersion } from "./version.js";
import { agentToolName, SERVER_NAME } from "./spawn-files.js";
import type { RunStateStore } from "./run-state.js";

type Event = Readonly<Record<string, unknown>>;

export interface Expectation {
  tools: readonly string[];
  servesTools: boolean;
}

const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const fieldsOf = (value: unknown): Event => (typeof value === "object" && value !== null ? (value as Event) : {});
const sameSet = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && [...left].sort().join("\n") === [...right].sort().join("\n");

export function parseEvent(line: string): Event | null {
  try {
    return fieldsOf(JSON.parse(line));
  } catch {
    return null;
  }
}

export function confinementProblem(init: Event, { tools, servesTools }: Expectation): string | null {
  const given = listOf(init["tools"]).map(String);
  if (!sameSet(given, tools)) return `the agent's tools are [${given.join(", ")}], not [${tools.join(", ")}]`;
  const servers = listOf(init["mcp_servers"]).map(fieldsOf);
  if (!sameSet(servers.map((s) => String(s["name"])), servesTools ? [SERVER_NAME] : [])) return "another MCP server is active";
  if (servers.some((server) => server["status"] !== "connected")) return "Flaio's tools didn't connect";
  if (init["permissionMode"] !== "dontAsk") return "the permission mode isn't dontAsk";
  if (listOf(init["slash_commands"]).length > 0 || listOf(init["skills"]).length > 0) return "skills or commands are active";
  if (listOf(init["plugins"]).some((p) => !String(fieldsOf(p)["source"]).endsWith("@builtin"))) return "a plugin is active";
  return isSupportedVersion(String(init["claude_code_version"])) ? null : "the Claude Code version isn't supported";
}

const toolUsesOf = (event: Event): string[] =>
  listOf(fieldsOf(event["message"])["content"])
    .map(fieldsOf)
    .filter((block) => block["type"] === "tool_use")
    .map((block) => String(block["name"]));

function recordUses(state: RunStateStore, names: readonly string[], { tools }: Expectation): void {
  names.forEach((name) =>
    state.setState((current) => {
      if (!tools.includes(name)) return { denied: [...current.denied, name] };
      const short = name.replace(agentToolName(""), "");
      return { announced: { ...current.announced, [short]: (current.announced[short] ?? 0) + 1 } };
    }),
  );
}

export function recordEvent(state: RunStateStore, event: Event, expected: Expectation): void {
  const { confirmed } = state.getState();
  if (event["type"] === "system" && event["subtype"] === "init") {
    const problem = confinementProblem(event, expected);
    state.setState({ problem, confirmed: problem === null, model: String(event["model"] ?? "") || null });
    return;
  }
  if (event["type"] === "assistant" || event["type"] === "user") {
    if (!confirmed) {
      state.setState({ problem: "the agent started before reporting its tools" });
      return;
    }
    if (event["type"] === "assistant") recordUses(state, toolUsesOf(event), expected);
    return;
  }
  if (event["type"] === "result") {
    state.setState({
      final: {
        subtype: String(event["subtype"]),
        isError: event["is_error"] === true,
        text: typeof event["result"] === "string" ? event["result"] : "",
        output: event["structured_output"] ?? null,
      },
    });
  }
}
