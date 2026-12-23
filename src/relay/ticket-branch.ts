// ---------------------------------------------------------------------------
// The name of a ticket's branch: `<KEY>-<slug of the title>` ("PAY-12-fix-login"),
// or `ticket/<id>` for a ticket without a key that is safe in a branch name.
//
// The Flaio server builds and recognises the same names (packages/shared
// item-branch.ts and item-key-match.ts there); ticket-branch.test.ts holds the
// cases both must agree on. Keys and titles come from the relay and are
// untrusted: a key counts only when it matches the pattern. Pure.
// ---------------------------------------------------------------------------

const SLUG_MAX_CHARS = 40;
const KEY_PATTERN = "[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,6}";
const TICKET_KEY_RE = new RegExp(`^${KEY_PATTERN}$`);
const KEYED_BRANCH_RE = new RegExp(`^${KEY_PATTERN}(-[a-z0-9]+)*$`);

/** What names a ticket's branch; both come from the relay. */
export interface TicketBranchNaming {
  key?: string | null;
  title?: string;
  /** The branch the ticket's earlier jobs reported, from whichever checkout they ran in. */
  branch?: string;
  /** The last commit a job of this ticket pushed to `branch`. */
  pushedHead?: string;
}

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

/** A full commit id, the only form of the relay's `pushedHead` that may reach git. */
export const isCommitSha = (value: unknown): value is string => typeof value === "string" && COMMIT_SHA_RE.test(value);

/** The key when it may appear in a branch name ("PAY-12"); null for "#41", "pay-12" or none. */
export const branchSafeKey = (key: unknown): string | null => (typeof key === "string" && TICKET_KEY_RE.test(key) ? key : null);

/** True for a name `keyedBranchName` can produce. The shape alone does not make a branch Flaio's: see branch-marks.ts. */
export const isKeyedBranchName = (name: unknown): name is string => typeof name === "string" && KEYED_BRANCH_RE.test(name);

/** False when the ticket has a branch-safe key and the name is not one it gives, whatever the title. */
export function isNameForKey(name: string, key: unknown): boolean {
  const safeKey = branchSafeKey(key);
  return safeKey === null || name === safeKey || name.startsWith(`${safeKey}-`);
}

/** Sanitize a string for use as a git branch segment */
export function sanitizeBranchSegment(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50);
}

/** A title as the tail of a branch name; "" when it has no letters or digits. */
export function branchSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, SLUG_MAX_CHARS)
    .replace(/-+$/, "");
}

/** `<KEY>-<slug>`, or the key alone when the title leaves no slug; null without a branch-safe key. */
export function keyedBranchName(key: string | null | undefined, title: string): string | null {
  const safeKey = branchSafeKey(key);
  if (safeKey === null) return null;
  const slug = branchSlug(title);
  return slug === "" ? safeKey : `${safeKey}-${slug}`;
}

export const legacyTicketBranchName = (ticketId: string): string => `ticket/${sanitizeBranchSegment(ticketId)}`;

export const ticketBranchName = ({ id, title, key }: { id: string; title: string; key?: string | null }): string =>
  keyedBranchName(key, title) ?? legacyTicketBranchName(id);

/**
 * True when git could not create `name` beside these branches, or would mix it
 * up with one of them: the same name in any letter case (file systems that
 * ignore case), or a branch below it ("PAY-12/x" for "PAY-12").
 */
export function isBranchNameTaken(name: string, branches: readonly string[]): boolean {
  const wanted = name.toLowerCase();
  return branches.map((branch) => branch.toLowerCase()).some((branch) => branch === wanted || branch.startsWith(`${wanted}/`));
}
