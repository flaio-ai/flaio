#!/usr/bin/env node
process.title = "flaio";

// Must stay the first import: it sets NODE_ENV so that React loads its
// production build (see node-env.ts for why). Static imports are hoisted, so
// the real entry point is loaded with a dynamic import afterwards.
import { restoreNodeEnv } from "./node-env.js";

await import("./main.js");

// React has picked its build by now. Hand the user's own NODE_ENV back so the
// agents we spawn inherit their environment unchanged.
restoreNodeEnv();
