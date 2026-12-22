// The git remote sent with a new ticket so the server can find its product.

import { getOriginUrl } from "../relay/runner-info.js";

const MAX_REMOTE_LENGTH = 2048;
const REMOTE_PROTOCOLS = ["https:", "http:", "ssh:", "git:"];
/** `git@github.com:owner/name.git` */
const SCP_REMOTE = /^[^\s/@:]+@[^\s/@:]+:[^\s]+$/;

function toUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** The remote without credentials or query; null for a local path or anything else that is not a hosted remote. */
export function shareableRemote(remote: string): string | null {
  if (remote.length > MAX_REMOTE_LENGTH) return null;
  if (!remote.includes("://")) return SCP_REMOTE.test(remote) ? remote : null;
  const url = toUrl(remote);
  if (!url || !REMOTE_PROTOCOLS.includes(url.protocol) || !url.host) return null;
  return `${url.protocol}//${url.host}${url.pathname}`;
}

/** The shareable `origin` remote of a directory; null when it has none. */
export function repositoryRemote(cwd: string): Promise<string | null> {
  return getOriginUrl(cwd).then((remote) => (remote === null ? null : shareableRemote(remote)));
}
