# Flaio CLI (`flaio`): rules for every session and agent

These rules are binding for all code you write or change here, and reviewers check every PR against them.

## 1. Stack

- Public npm package `flaio` (MIT). Ink/React TUI that runs AI CLI agents in PTYs, plus a headless daemon, a hooks server, an MCP server, connectors (Slack, Discord, Telegram) and the relay client.
- TypeScript, ESM, NodeNext: keep `.js` extensions in import specifiers. Vitest for tests.
- State is **zustand vanilla** stores in `src/store/*-store.ts`. Not remodel, not Redux.
- Releases go through changesets: every user-facing change adds a `.changeset/*.md` entry (patch or minor).

## 2. Coding standards (all code)

**These rules shape how code is written, never what gets built.** If a rule seems to force dropping or weakening a feature, the rule is wrong for that case: keep the feature, write it as close to the rules as you can, and say so in the PR (and to the owner) so the rule can be fixed. Never remove behaviour to satisfy a rule or a lint check.

Tests and test fixtures are exempt from the immutability and functional-style rules, not from the others.

### Immutable only
No reassignment and no in-place change of data.
- `const`, never `let` or `var`. No reassigned parameters.
- No `push`, `pop`, `splice`, `shift`, `unshift`, in-place `sort` / `reverse`, `delete`, and no assigning to a property of an argument, of store state, or of anything the function did not create.
- Build new values: spread, `map`, `filter`, `reduce`, `flatMap`, `toSorted`, `toReversed`, `Object.fromEntries`.
- Store updates replace state: `set((s) => ({ sessions: [...s.sessions, session] }))`, never `s.sessions.push(session)`.
- Exempt where the platform forces it: byte and terminal buffers in the PTY and screen code (`src/terminal/`, ring buffers) may reuse buffers for memory reasons. Keep that inside the buffer module, behind a pure interface, and say why in a one-line comment.

```ts
// wrong
let waiting = 0;
const names: string[] = [];
for (const s of sessions) { if (s.status === "waiting") { waiting++; names.push(s.name); } }

// right
const waitingSessions = sessions.filter((s) => s.status === "waiting");
const names = waitingSessions.map((s) => s.name);
const waiting = waitingSessions.length;
```

### Functional over imperative
- No `for`, `for…of`, `for…in`, `while` or `do` loops. Use `map` / `filter` / `reduce` / `flatMap` / `some` / `every` / `find` and composition. Stream and event processing uses the stream or emitter APIs, not polling loops.
- Pure functions: same input, same output, no hidden reads or writes of outside state.
- Expressions and early returns instead of flags that are set and checked later.
- Side effects live at the edges (store actions, services, handlers, the daemon, connectors), never inside a function that computes a value.

### Atomic functions and files
- One function does one thing and its name says what. Split a function that mixes steps, takes a flag that switches it between two behaviours, or is long enough that its parts want names. Split it; don't add comments between the parts.
- Files stay small and single-purpose. Caps: an Ink component file about 200 lines, any other module about 300 lines. Past the cap, split by responsibility. Existing large files (`src/app.tsx` and others) are debt: don't grow them, extract what you touch.

### Async: prefer `.then()` / `.catch()` (a preference, not a lint rule)
- For one async call, prefer a `.then()` / `.catch()` chain to `try { await … } catch`.
- Never start a promise inside another promise's `.then()` and chain on it there (promise hell). Return the next promise so the chain stays flat, or, when calls depend on each other, use plain `async` / `await` in sequence with one `.catch()` where the function is called.
- `await` without try/catch is fine when the caller handles the rejection with `.catch()`.
- Synchronous APIs that throw (`JSON.parse`, `new URL`): wrap them once in a small named helper (`parseJson`, `toUrl`) that returns a result or `null`, and keep the try/catch inside it.

```ts
// preferred for a single call
return createProduct(input)
  .then((res) => {
    notices.info("Created");
    return res;
  })
  .catch((err: Error) => {
    notices.error(`Couldn't create the product: ${err.message}`);
    return null;
  });

// wrong: promise hell
loadProduct(id).then((product) =>
  loadRepos(product.repoIds).then((repos) =>
    saveLinks(product, repos).then(() => notices.info("Linked")),
  ),
);

// right: dependent calls read top to bottom; the caller adds one .catch()
const linkProductRepos = async (id: string): Promise<void> => {
  const product = await loadProduct(id);
  const repos = await loadRepos(product.repoIds);
  await saveLinks(product, repos);
};
```

### Names carry the meaning
Names make the code readable without explanatory comments. Lint and type-check directives are fine.

### Types and errors
- Strict types; no `any` and no loose assertions unless a third-party library forces it.
- Every async operation, file read, socket and child process has explicit error handling (`.catch()` on the promise, an `error` listener on the stream or socket). A failing hook, connector or relay call must never crash the TUI or slow the agent.
- No `TODO` placeholders or "rest of the code" stubs.

## 3. Lint enforces these rules

- `npm run lint` fails on new violations of the rules above: `let`, loops, mutation, reassigned parameters, file caps, and in components: async code, fetch, timers, direct store access, and file system, process or network modules.
- Violations that already existed when the rules arrived are listed in `eslint-suppressions.json`. Never add to that file by hand and never run `--suppress-all` again. When you clean up old code, run `npm run lint:prune` so the file shrinks.
- If a file you touch already has suppressed violations of a rule and you add one more, lint reports all of them. Fix the file rather than working around it.
- An inline `eslint-disable-next-line` needs a reason after `--` and is only for code at the edge that must hold state (a PTY or screen buffer, an in-memory registry).

## 4. Ink components only render

- A component reads props and store values, renders, and calls store actions. Nothing else.
- No file system, network, socket, child-process, timer or relay calls in a component or a component-level hook. Put them in a store action or a service, and have the component call that action.
- Deriving, filtering, sorting or grouping data goes in pure helpers next to the store or feature, not in the component body.
- Allowed: local `useState` for transient UI state, and terminal-only effects (input handling, measuring size).
- One component, one job. Split when it has more than one responsibility, renders several distinct sections, repeats a block, or passes about 200 lines.

## 5. State access

- Components read stores only through custom hooks in their own files under `src/ui/hooks/` (`use-team.ts`, `use-session-context.ts`, …), built on `useSyncExternalStore` with a selector. No `useSyncExternalStore`, `store.getState()` or `store.subscribe()` directly in a component.
- Store selectors are named after the value they return, with no `select` prefix.
- Store actions are the only writers of store state.

## 6. Before you write code

1. **Impact:** list the files, relay messages, hook payloads and config files the change touches, and their other callers.
2. **Failure states:** name at least two (relay down, daemon not running, hook timeout, malformed payload) and how each is caught, logged and shown.
3. **Tests:** plan unit and integration tests and the mocks they need. Anything that writes user config (`~/.claude/settings.json`, `~/.claude.json`, `~/.config/flaio/`) is tested against a temp HOME only.

## 7. Done means

- Tests cover the change: the success path and the failure states. A test that would also pass on the old code does not test the change.
- `npm run lint`, `npm run type-check` and `npm test` pass, and a changeset is added for user-facing changes.
- The diff follows section 2 and `npm run lint` has no errors. Before opening a PR, check your own diff for `let`, loops, mutation, oversized files and logic in components.

## 8. Commands

```bash
npm run dev          # tsx src/cli.tsx; dev:local points at a localhost relay
npm run build | test | lint | type-check
```

## 9. Don't

- Don't modify a real user's `~/.claude/settings.json` or `~/.claude.json` from tests or scripts. Only the user runs `flaio setup --global`.
- Be careful with long-running PTY and buffer code: it has a memory-pressure history (`--max-old-space-size`, `dev:debug-gc`, `dev:debug-heap`).
