---
"flaio-cli": minor
---

Agents can now propose product-level notes: `propose_memory` takes `scope: "product"` for what is true across a product's repositories (domain rules, contracts between services, product decisions). Flaio picks the product from the session's work, and your organisation's approval setting applies. On a Flaio platform that does not support it yet, the agent is told to use a repo note.
