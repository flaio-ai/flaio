const REMOVED = "[removed]";

const PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bwhsec_[A-Za-z0-9]{16,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
  /\bsntry[sua]_[A-Za-z0-9_=+/-]{20,}/g,
  /\bnpm_[A-Za-z0-9]{36}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /(?<=:\/\/)[^\s/@'"]+:[^\s/@'"]+(?=@)/g,
  /(?<=(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|credentials)["']?\s{0,4}[=:]\s{0,4}["'])[^"'\s]{8,}/gi,
];

const removedKeepingLines = (match: string): string => `${REMOVED}${"\n".repeat(match.split("\n").length - 1)}`;

export const redactSecrets = (text: string): string =>
  PATTERNS.reduce((current, pattern) => current.replace(pattern, removedKeepingLines), text);
