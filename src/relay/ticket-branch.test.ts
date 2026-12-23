import { describe, expect, it } from "vitest";
import { branchSlug, isBranchNameTaken, isKeyedBranchName, isNameForKey, keyedBranchName, legacyTicketBranchName, ticketBranchName } from "./ticket-branch.js";

/** How the server reads the key back from a branch that starts with one (keysInBranch in its item-key-match.ts). */
const leadingKeyOf = (branch: string): string | null => /^([A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]{0,6})(?![A-Za-z0-9]|\.[0-9])/.exec(branch)?.[1]?.toUpperCase() ?? null;

// The same cases as "ticket branch names" in the server's packages/shared/src/item-key-match.test.ts.
describe("ticket branch names", () => {
  it("is the key and the title as a slug", () => {
    expect(keyedBranchName("PAY-12", "Fix login")).toBe("PAY-12-fix-login");
    expect(keyedBranchName("FL-3", "  Crash: `null` in /api/users?id=7  ")).toBe("FL-3-crash-null-in-api-users-id-7");
    expect(keyedBranchName("PAY-12", "Ünïcode tïtle ✓")).toBe("PAY-12-n-code-t-tle");
  });

  it("cuts a long title at 40 characters without a trailing dash", () => {
    const name = keyedBranchName("PAY-12", "Make the onboarding checklist remember where each person stopped");
    expect(name).toBe("PAY-12-make-the-onboarding-checklist-remember-w");
    expect(branchSlug("a".repeat(39) + " b")).toBe("a".repeat(39));
  });

  it("is the key alone when the title leaves no slug", () => {
    expect(keyedBranchName("PAY-12", "???")).toBe("PAY-12");
    expect(keyedBranchName("PAY-12", "")).toBe("PAY-12");
  });

  it("has no keyed name for a key that is unsafe in a branch or missing", () => {
    expect(keyedBranchName("#41", "Fix login")).toBeNull();
    expect(keyedBranchName("pay-12", "Fix login")).toBeNull();
    expect(keyedBranchName("PAY-12; rm -rf", "Fix login")).toBeNull();
    expect(keyedBranchName("PAY-12\n", "Fix login")).toBeNull();
    expect(keyedBranchName(null, "Fix login")).toBeNull();
    expect(keyedBranchName(undefined, "Fix login")).toBeNull();
  });

  it("falls back to the older ticket branch", () => {
    expect(ticketBranchName({ id: "local_757ECCBA", title: "Fix login" })).toBe("ticket/local-757eccba");
    expect(ticketBranchName({ id: "local_757eccba", title: "Fix login", key: "#41" })).toBe("ticket/local-757eccba");
    expect(ticketBranchName({ id: "local_757eccba", title: "Fix login", key: "PAY-12" })).toBe("PAY-12-fix-login");
    expect(legacyTicketBranchName("jira_PAY-12")).toBe("ticket/jira-pay-12");
  });

  it("gives a branch whose key is found again", () => {
    expect(leadingKeyOf(keyedBranchName("PAY-12", "Fix login 2")!)).toBe("PAY-12");
    expect(leadingKeyOf(keyedBranchName("PAY-12", "404 page")!)).toBe("PAY-12");
  });
});

it("recognises only names it can produce", () => {
  ["PAY-12", "PAY-12-fix-login", "ENG2-7-404-page"].forEach((name) => expect(isKeyedBranchName(name)).toBe(true));
  ["main", "ticket/other", "PAY-12-fix/../x", "pay-12-fix", "PAY-12-", "PAY-12-Fix", "PAY-012", "-PAY-12", "PAY-12-a\n"].forEach((name) =>
    expect(isKeyedBranchName(name)).toBe(false),
  );
});

it("a name is taken in any letter case, and by a branch below it", () => {
  expect(isBranchNameTaken("PAY-12", ["main", "PAY-12-fix"])).toBe(false);
  expect(isBranchNameTaken("PAY-12", ["pay-12"])).toBe(true);
  expect(isBranchNameTaken("PAY-12", ["PAY-12/step-1"])).toBe(true);
});

describe("isNameForKey", () => {
  it.each(["PAY-12", "PAY-12-fix-login"])("takes %s for the key PAY-12", (name) => expect(isNameForKey(name, "PAY-12")).toBe(true));

  it.each(["PAY-1", "PAY-123", "PAY-123-fix-login", "WEB-12-fix-login"])("does not take %s for the key PAY-12", (name) => expect(isNameForKey(name, "PAY-12")).toBe(false));

  it.each([undefined, null, "#41", "pay-12"])("cannot tell without a branch-safe key (%s)", (key) => expect(isNameForKey("PAY-12-fix-login", key)).toBe(true));
});
