---
"@omnidotdev/manifold-api": patch
---

Plan limits (repositories, API tokens, webhooks, namespaces, and storage) are read correctly when the billing service sends them as numbers, instead of failing the request.
