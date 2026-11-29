---
"@omnidotdev/manifold-api": patch
---

Stop treating missing entitlements as unlimited, and enforce storage on real upload sizes

- Entitlements resolve with not-found/unavailable semantics: a workspace with no billing account is on the free tier, an Aether outage keeps the last plan seen (else the free tier), and a missing or unparseable entitlement value resolves to the tier's catalog default. Previously any of these meant unlimited private repos, namespaces, API tokens, webhooks, and storage.
- OCI blob uploads are bounded by the workspace's remaining storage quota as they arrive: a declared `Content-Length` that does not fit is refused with 402 before any byte is read, and a running byte count aborts the upload (402, session discarded) once it passes the quota. Previously storage was only checked when an upload started, with zero incoming bytes.
- The global request body ceiling drops from 32 GiB to 10 GiB and is configurable with `MAX_REQUEST_BODY_BYTES`.
