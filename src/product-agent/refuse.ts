import type {
  CliBrowseDirResultMsg,
  CliBrowseFilesResultMsg,
  CliDriversResultMsg,
  CliGitInfoResultMsg,
  CliTicketStatusMsg,
} from "../relay/relay-protocol.js";

export const REFUSAL = "This Flaio connection is a product agent: it only answers product questions.";

const UNASKED: ReadonlySet<string> = new Set(["relay_user_settings"]);

export type RefusalReply =
  | CliBrowseDirResultMsg
  | CliBrowseFilesResultMsg
  | CliDriversResultMsg
  | CliGitInfoResultMsg
  | CliTicketStatusMsg;

export interface Refusal {
  line: string;
  reply: RefusalReply | null;
}

type Fields = Readonly<Record<string, unknown>>;

const fieldsOf = (value: unknown): Fields => (typeof value === "object" && value !== null ? (value as Fields) : {});
const text = (value: unknown): string => (typeof value === "string" ? value : "");

function ticketRefusal(msg: Fields): RefusalReply {
  return {
    type: "cli_ticket_status",
    ticketId: text(msg["ticketId"]),
    sessionId: text(msg["sessionId"]),
    status: "error",
    message: REFUSAL,
  };
}

function replyTo(type: string, msg: Fields): RefusalReply | null {
  const request = { requestId: text(msg["requestId"]), viewerId: text(msg["viewerId"]) };
  const listing = { ...request, resolvedPath: text(msg["path"]), directories: [], error: REFUSAL };
  switch (type) {
    case "relay_browse_dir":
      return { type: "cli_browse_dir_result", ...listing };
    case "relay_browse_files":
      return { type: "cli_browse_files_result", ...listing, files: [] };
    case "relay_list_drivers":
      return { type: "cli_drivers_result", viewerId: request.viewerId, drivers: [] };
    case "relay_request_git_info":
      return {
        type: "cli_git_info_result",
        ...request,
        branch: null,
        remoteUrl: null,
        commits: [],
        changedFiles: 0,
        isClean: true,
        error: REFUSAL,
      };
    case "relay_start_planning":
    case "relay_start_interactive_planning":
    case "relay_start_implementation":
    case "relay_request_changes":
      return ticketRefusal(msg);
    default:
      return null;
  }
}

export function refusalOf(raw: unknown): Refusal | null {
  const msg = fieldsOf(raw);
  const type = text(msg["type"]).slice(0, 64);
  if (UNASKED.has(type)) return null;
  return {
    line: `Refused a message from Flaio (${type || "unreadable"}): this connection only answers product questions.`,
    reply: replyTo(type, msg),
  };
}
