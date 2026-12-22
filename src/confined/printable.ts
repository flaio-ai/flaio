import { stripVTControlCharacters } from "node:util";

const CONTROL_EXCEPT_TAB_NEWLINE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const DIRECTION_OVERRIDES = /[\u202a-\u202e\u2066-\u2069]/g;

export const printable = (value: string): string =>
  stripVTControlCharacters(value).replace(CONTROL_EXCEPT_TAB_NEWLINE, "").replace(DIRECTION_OVERRIDES, "");
