// The git remote sent with a new ticket so the server can find its product.

import { getOriginUrl } from "../relay/runner-info.js";

const MAX_REMOTE_LENGTH = 2048;
const REMOTE_PROTOCOLS = ["https:", "http:", "ssh:", "git:"];
/** `git@github.com:owner/name.git`: the host, then the path. */
const SCP_REMOTE = /^[^\s/@:]+@([^\s/@:]+):\/*([^\s]+)$/;

function toUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** An scp-style remote as an ssh URL: without its user, the relay does not recognise the scp form. */
function scpRemoteAsUrl(remote: string): string | null {
  const [, host, path] = SCP_REMOTE.exec(remote) ?? [];
  return host && path ? `ssh://${host}/${path}` : null;
}

/** The remote without user, credentials or query; null for a local path or anything else that is not a hosted remote. */
export function shareableRemote(remote: string): string | null {
  if (remote.length > MAX_REMOTE_LENGTH) return null;
  if (!remote.includes("://")) return scpRemoteAsUrl(remote);
  const url = toUrl(remote);
  if (!url || !REMOTE_PROTOCOLS.includes(url.protocol) || !url.host) return null;
  return `${url.protocol}//${url.host}${url.pathname}`;
}

/** The shareable `origin` remote of a directory; null when it has none. */
export function repositoryRemote(cwd: string): Promise<string | null> {
  return getOriginUrl(cwd).then((remote) => (remote === null ? null : shareableRemote(remote)));
}
