---
"@omnidotdev/manifold-api": patch
---

Security: with registry auth on, `/v2/_catalog` now lists only its own repository (plus public ones) to a token scoped to one repository. Before, such a token saw the names of every repository in its namespace.
