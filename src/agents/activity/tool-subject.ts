import { stripTerminalControls } from "../../contracts/display-text.js";

const SUBJECT_MAX_LENGTH = 120;
const SUBJECT_FIELDS = ["file_path", "notebook_path", "pattern", "path", "url", "description", "query"] as const;

const firstLine = (text: string): string => text.split("\n").find((line) => line.trim())?.trim() ?? "";

const truncate = (text: string): string =>
  text.length > SUBJECT_MAX_LENGTH ? `${text.slice(0, SUBJECT_MAX_LENGTH - 1)}…` : text;

const stringField = (input: Readonly<Record<string, unknown>>, field: string): string | null => {
  const value = input[field];
  return typeof value === "string" && value.trim() ? value : null;
};

export const toolSubject = (tool: string, input: Readonly<Record<string, unknown>>): string | null => {
  const command = tool === "Bash" ? stringField(input, "command") : null;
  const raw = command ?? SUBJECT_FIELDS.map((field) => stringField(input, field)).find((value) => value !== null) ?? null;
  const line = raw === null ? "" : firstLine(stripTerminalControls(raw));
  return line ? truncate(line) : null;
};
