---
"flaio-cli": patch
---

Fix memory leaks that crashed the CLI after 1-2 hours. React was running its development build, which records a performance entry for every render that Node never frees; the CLI now always loads React's production build, whatever NODE_ENV is set to, without changing the environment agents inherit. The terminal view also no longer feeds Ink's unbounded text-measurement cache, and updates rows in place instead of remounting them. Dependencies are updated within their current major versions.
