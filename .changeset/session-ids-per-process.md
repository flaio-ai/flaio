---
"flaio-cli": patch
---

Session ids now carry a random per-process tag (`session-1-a1b2c3`), so two people running Flaio no longer register the same id on the relay and replace each other's sessions. A session whose id the relay refuses stays local instead of retrying.
