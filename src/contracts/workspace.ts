// MIRROR of flaio-app packages/shared/src/authz/workspace.ts — keep the two in sync.
// Workspace ids (design doc §2.1–2.3, migration step M1).
//
// The workspace is the tenant. Until workspace documents exist, a workspace id
// is derived from what a document already carries:
//   - an org workspace keeps its Clerk org id (`orgs/{orgId}`), so nothing is renamed;
//   - a personal workspace is `u_{uid}`.
// `workspaceIdFor({ orgId, uid })` is the one rule every writer and the
// backfill use: `orgId ?? "u_" + uid`.

/** Prefix of a personal workspace id. Clerk org ids start with `org_`, Clerk user ids with `user_`. */
export const PERSONAL_WORKSPACE_PREFIX = "u_";

/** A personal workspace id: `u_{uid}`. */
export type PersonalWorkspaceId = `${typeof PERSONAL_WORKSPACE_PREFIX}${string}`;

/**
 * Id of a workspace: an org id (the same string as `AuthzContext` memberships'
 * `workspaceId`) or a personal workspace id.
 */
export type WorkspaceId = string;

export type WorkspaceKind = "personal" | "org";

export type ParsedWorkspaceId =
  | { kind: "personal"; workspaceId: PersonalWorkspaceId; uid: string }
  | { kind: "org"; workspaceId: WorkspaceId; orgId: string };

/** Firestore document ids are at most 1500 bytes; ids here are far shorter in practice. */
const MAX_ID_LENGTH = 512;

/** A string usable as one Firestore path segment (and so as a workspace, org or user id). */
function isPathSegment(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH &&
    !value.includes("/") &&
    value !== "." &&
    value !== ".." &&
    !/^__.*__$/.test(value)
  );
}

/** `u_{uid}`. Throws on an empty or path-unsafe uid, so a bad id never reaches a write. */
export function personalWorkspaceId(uid: string): PersonalWorkspaceId {
  if (!isPathSegment(uid)) {
    throw new Error(`Invalid uid for a personal workspace id: ${JSON.stringify(String(uid).slice(0, 64))}`);
  }
  return `${PERSONAL_WORKSPACE_PREFIX}${uid}`;
}

/** True for `u_{uid}` with a non-empty uid. */
export function isPersonalWorkspaceId(value: unknown): value is PersonalWorkspaceId {
  return (
    isPathSegment(value) &&
    value.startsWith(PERSONAL_WORKSPACE_PREFIX) &&
    value.length > PERSONAL_WORKSPACE_PREFIX.length
  );
}

/**
 * The workspace a document belongs to: its org when it has one, otherwise the
 * owner's personal workspace. An empty-string orgId counts as no org.
 */
export function workspaceIdFor(input: { orgId?: string | null; uid: string }): WorkspaceId {
  const { orgId, uid } = input;
  if (orgId === undefined || orgId === null || orgId === "") return personalWorkspaceId(uid);
  if (!isPathSegment(orgId)) {
    throw new Error(`Invalid orgId for a workspace id: ${JSON.stringify(String(orgId).slice(0, 64))}`);
  }
  if (orgId.startsWith(PERSONAL_WORKSPACE_PREFIX)) {
    // An org id must never be mistaken for someone's personal workspace.
    throw new Error(`orgId may not start with "${PERSONAL_WORKSPACE_PREFIX}": ${JSON.stringify(orgId.slice(0, 64))}`);
  }
  return orgId;
}

/** Split a workspace id into its kind and owner. Returns null for anything that is not a valid id. */
export function parseWorkspaceId(value: unknown): ParsedWorkspaceId | null {
  if (!isPathSegment(value)) return null;
  if (value.startsWith(PERSONAL_WORKSPACE_PREFIX)) {
    if (!isPersonalWorkspaceId(value)) return null;
    return { kind: "personal", workspaceId: value, uid: value.slice(PERSONAL_WORKSPACE_PREFIX.length) };
  }
  return { kind: "org", workspaceId: value, orgId: value };
}

/**
 * The workspace id stored on a document, or the one it implies (legacy
 * documents written before M1 have none). Readers use this; writers use
 * `workspaceIdFor` and always store the field.
 */
export function resolveWorkspaceId(doc: {
  workspaceId?: unknown;
  orgId?: string | null;
  uid: string;
}): WorkspaceId {
  if (parseWorkspaceId(doc.workspaceId) !== null) return doc.workspaceId as WorkspaceId;
  return workspaceIdFor({ orgId: doc.orgId, uid: doc.uid });
}
