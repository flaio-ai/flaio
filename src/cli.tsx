#!/usr/bin/env node
process.title = "flaio";

// React (and react-reconciler, which Ink uses) pick their development build
// unless NODE_ENV is "production". The development build records a
// performance.measure() entry for every component render, and Node keeps those
// entries forever — with the terminal view rendering ~15 times a second that
// leaked about 1 MB/s and crashed the CLI after 1-2 hours.
//
// Static imports are hoisted, so this has to be set here, before the real
// entry point (and React with it) is loaded by the dynamic import below.
process.env.NODE_ENV ??= "production";

await import("./main.js");
