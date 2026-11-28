---
"@omnidotdev/manifold-api": patch
---

Security: with registry auth on, a cross-repository blob mount (`POST /v2/<name>/blobs/uploads/?mount=<digest>&from=<repo>`) now links a blob only from the named `from` repository, and only when the request's token may read it. Before, a digest found in any repository was linked, so a token that could push to one repository could read any private layer whose digest it knew. A mount that is refused falls back to a normal upload, as the distribution spec allows, so clients keep working.
