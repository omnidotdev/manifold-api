---
"@omnidotdev/manifold-api": patch
---

Security: creating an API token with `POST /api/tokens` now takes the same checks as the dashboard's GraphQL path: the caller must be an admin or owner of the workspace that owns the namespace, and a repository-scoped token must name a repository of that namespace. Before, any signed-in account could create a token, at any scope, for any namespace whose id it knew, including the platform's own image namespace.
