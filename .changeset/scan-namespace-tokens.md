---
"@omnidotdev/manifold-api": patch
---

Vulnerability scans of private images now work in every namespace while registry auth is on. Each scan pulls its image with a read token of that image's own namespace, minted for the one pull and revoked right after, instead of one configured credential that could only read a single namespace (scans of private images anywhere else failed). Expired scan tokens are deleted with the broker's.
