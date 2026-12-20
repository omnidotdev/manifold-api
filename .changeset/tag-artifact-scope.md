---
"@omnidotdev/manifold-api": patch
---

A tag can now only point at an artifact in its own repository, and artifacts can no longer be edited through the GraphQL API. API tokens are now limited to the namespace or repository they were created for, for both reads and writes through the GraphQL API.
