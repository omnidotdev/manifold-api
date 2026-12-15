---
"@omnidotdev/manifold-api": patch
---

Let workspace owners and admins list and revoke every API token of their workspace, not only the ones they minted: `GET /api/tokens?organizationId=<workspace>` lists them with who minted each, and `DELETE /api/tokens/<id>` revokes any of them.
