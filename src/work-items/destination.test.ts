import { describe, expect, it } from "vitest";
import { destinationForBoard, findProduct, needsBoardChoice } from "./destination.js";
import { shareableRemote } from "./repository-remote.js";
import { billing, DOCS, docs, PAY } from "./work-items.fixtures.js";

const payRef = { attachmentId: "a1", resourceId: "10001" };

describe("destinationForBoard", () => {
  it("finds a board by id, name, label or key, and with it the product", () => {
    ["10001", "pay payments", "Jira · PAY Payments", "PAY"].forEach((query) =>
      expect(destinationForBoard([billing, docs], query)).toEqual({ productId: "p1", syncTarget: payRef }),
    );
  });

  it("only looks in the named product", () => {
    expect(() => destinationForBoard([billing, docs], "PAY", "p2")).toThrow(/Unknown board "PAY".*\n.*Linear · Docs team/);
  });

  it("refuses a board linked to several products until one is named", () => {
    const both = [billing, { ...docs, syncTargets: [DOCS, { ...PAY, attachmentId: "a9" }] }];
    expect(() => destinationForBoard(both, "PAY")).toThrow(/several boards/);
    expect(destinationForBoard(both, "PAY", "p2")).toEqual({ productId: "p2", syncTarget: { attachmentId: "a9", resourceId: "10001" } });
  });
});

describe("findProduct", () => {
  it("matches an id or a name and lists the products otherwise", () => {
    expect(findProduct([billing, docs], "p2")).toBe(docs);
    expect(findProduct([billing, docs], "billing")).toBe(billing);
    expect(() => findProduct([billing, docs], "Nope")).toThrow(/Billing \(p1\)/);
    expect(() => findProduct([billing, { ...docs, name: "Billing" }], "billing")).toThrow(/several products/);
    expect(() => findProduct([], "x")).toThrow(/no products/);
  });
});

it("needs a board choice only with several boards and no default", () => {
  expect(needsBoardChoice(billing)).toBe(true);
  expect(needsBoardChoice({ ...billing, defaultSyncTarget: payRef })).toBe(false);
  expect(needsBoardChoice(docs)).toBe(false);
});

it("shares a remote without credentials, and never a local path", () => {
  expect(shareableRemote("https://me:ghp_secret@github.com/acme/app.git?x=1")).toBe("https://github.com/acme/app.git");
  expect(shareableRemote("ssh://git@github.com:22/acme/app.git")).toBe("ssh://github.com:22/acme/app.git");
  expect(shareableRemote("git@github.com:acme/app.git")).toBe("ssh://github.com/acme/app.git");
  expect(shareableRemote("jane.doe@github.com-work:acme/app.git")).toBe("ssh://github.com-work/acme/app.git");
  expect(shareableRemote("deploy@git.example.com:/srv/app.git")).toBe("ssh://git.example.com/srv/app.git");
  ["/Users/me/app", "../app", "file:///Users/me/app", "C:\\app"].forEach((remote) => expect(shareableRemote(remote)).toBeNull());
});
