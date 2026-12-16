import { describe, expect, it } from "vitest";
import { must } from "./team-fixtures.js";
import { answerForKey, buildNeedsYou, canReplyWithText, describeAnswer, sessionLabelFor } from "./needs-you.js";
import { attention, teamSession } from "./team-fixtures.js";
import { SESSION_ATTENTION_KINDS } from "../../contracts/live-sessions.js";

describe("buildNeedsYou", () => {
  it("lists your items first, then teammates', each oldest first", () => {
    const items = buildNeedsYou({
      local: [{ sessionId: "session-1", label: "flaio", attention: [attention("r2", { createdAt: 20 }), attention("r1", { createdAt: 10 })] }],
      team: [teamSession("t1", { attention: [attention("r3", { createdAt: 5 })] })],
      myUid: "u-me",
    });
    expect(items.map((i) => i.requestId)).toEqual(["r1", "r2", "r3"]);
    expect(items[0]).toMatchObject({ mine: true, owner: "you", sessionLabel: "flaio" });
    expect(items[2]).toMatchObject({ mine: false, owner: "Ana Ruiz", sessionLabel: "web-app" });
  });

  it("shows a session of this process once, but keeps a teammate's session with the same local id", () => {
    const local = [{ sessionId: "session-1", label: "flaio", attention: [attention("r1")] }];
    const echoed = teamSession("session-1", { ownerUid: "u-me", attention: [attention("r1")] });
    const teammates = teamSession("session-1", { ownerUid: "u-ana", attention: [attention("r9")] });
    const items = buildNeedsYou({ local, team: [echoed, teammates], myUid: "u-me" });
    expect(items.map((i) => `${i.owner}:${i.requestId}`)).toEqual(["you:r1", "Ana Ruiz:r9"]);
  });

  it("lists your approvals, and teammates' questions and CI notices, never a teammate's approval", () => {
    const items = buildNeedsYou({
      local: [{ sessionId: "s1", label: "flaio", attention: [attention("mine", { kind: "approval", toolName: "Bash" })] }],
      team: [
        teamSession("t1", { attention: [attention("theirs", { kind: "approval" }), attention("q", { options: ["Yes", "No"], createdAt: 2_000 })] }),
        teamSession("t2", { ownerUid: "u-ben", ownerName: null, attention: [attention("ci", { kind: "ci_failed" })] }),
      ],
      myUid: "u-me",
    });
    const byId = Object.fromEntries(items.map((i) => [i.requestId, i]));
    expect(byId.mine?.mode).toBe("approval");
    expect(byId.q?.mode).toBe("options");
    expect(byId.ci).toMatchObject({ mode: "none", note: "CI failed", owner: "a teammate" });
    // A teammate's approval stays off the list (it shows on their Live now row).
    expect(items.map((i) => i.requestId)).toEqual(["mine", "ci", "q"]);
  });

  it("your session on another machine counts as yours (and its approval is yours to answer)", () => {
    const items = buildNeedsYou({
      local: [],
      team: [teamSession("laptop-1", { ownerUid: "u-me", attention: [attention("a", { kind: "approval" })] })],
      myUid: "u-me",
    });
    expect(items[0]).toMatchObject({ mine: true, owner: "you", mode: "approval" });
  });
});

describe("answer keys", () => {
  const [approval, options, text] = buildNeedsYou({
    local: [{ sessionId: "s", label: "x", attention: [
      attention("a", { kind: "approval", createdAt: 1 }),
      attention("o", { options: ["Postgres", "SQLite"], createdAt: 2 }),
      attention("t", { createdAt: 3 }),
    ] }],
    team: [],
    myUid: null,
  });

  it("y/n allow or deny an approval; digits pick an option", () => {
    expect(answerForKey(must(approval), "y")).toEqual({ type: "allow" });
    expect(answerForKey(must(approval), "n")).toEqual({ type: "deny" });
    expect(answerForKey(must(approval), "1")).toBeNull();
    expect(answerForKey(must(options), "2")).toEqual({ type: "option", option: "SQLite" });
    expect(answerForKey(must(options), "3")).toBeNull();
    expect(answerForKey(must(text), "y")).toBeNull();
  });

  it("text replies only where a question allows them", () => {
    expect(canReplyWithText(must(approval))).toBe(false);
    expect(canReplyWithText(must(options))).toBe(true);
    expect(canReplyWithText(must(text))).toBe(true);
  });

  it("describes answers for the answered list", () => {
    expect(describeAnswer({ type: "allow" })).toBe("allowed");
    expect(describeAnswer({ type: "deny", reason: "no" })).toBe("denied");
    expect(describeAnswer({ type: "option", option: "SQLite" })).toBe("SQLite");
    expect(describeAnswer({ type: "text", text: "use redis" })).toBe("use redis");
  });

  it("labels sessions by folder, repo or orchestrator", () => {
    expect(sessionLabelFor({ cwd: "/a/b/api", repoFullName: null, kind: null, displayName: "C" })).toBe("api");
    expect(sessionLabelFor({ cwd: "", repoFullName: "acme/site", kind: null, displayName: "C" })).toBe("site");
    expect(sessionLabelFor({ cwd: "/x", repoFullName: null, kind: "orchestrator", displayName: "C" })).toBe("Orchestrator");
  });
});

describe("matches the web home's Needs you rule (L3, web-app models/live/logic.ts)", () => {
  it("excludes only teammates' approvals; every other kind, and all of your own, are kept", () => {
    const kinds = SESSION_ATTENTION_KINDS;
    const teammate = teamSession("t", { attention: kinds.map((kind, i) => attention(`t-${kind}`, { kind, createdAt: i })) });
    const ownElsewhere = teamSession("o", { ownerUid: "u-me", attention: kinds.map((kind, i) => attention(`o-${kind}`, { kind, createdAt: i })) });
    const local = [{ sessionId: "l", label: "here", attention: kinds.map((kind, i) => attention(`l-${kind}`, { kind, createdAt: i })) }];
    const listed = new Set(buildNeedsYou({ local, team: [teammate, ownElsewhere], myUid: "u-me" }).map((i) => i.requestId));
    for (const kind of kinds) {
      expect(listed.has(`l-${kind}`)).toBe(true);
      expect(listed.has(`o-${kind}`)).toBe(true);
      expect(listed.has(`t-${kind}`)).toBe(kind !== "approval");
    }
  });
});
