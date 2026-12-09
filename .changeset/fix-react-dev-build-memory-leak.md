---
"flaio-cli": patch
---

Fix a memory leak that crashed the CLI after 1-2 hours. React was running its development build, which records a performance entry for every render that Node never frees. The CLI now runs React in production mode, clears the performance timeline periodically, and updates terminal rows in place instead of remounting them.
