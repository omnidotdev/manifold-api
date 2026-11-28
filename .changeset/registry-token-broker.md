---
"@omnidotdev/manifold-api": minor
---

Added a registry token broker for platform identities. A subject configured in `REGISTRY_TOKEN_BROKERS` (such as the Fractal operator's Kubernetes service account) presents its OIDC identity token to `POST /api/broker/tokens` and gets a short-lived token for a namespace under its name prefix: a read token that pulls the whole namespace (30 days by default, at most 90), or a write token that pushes exactly one repository (1 hour by default, at most 6). The namespace, and a write token's private repository, is created on first use for the broker's organization; a namespace that already belongs to anyone else is never adopted. The broker never mints admin tokens, is refused on the public host unless configured otherwise, can revoke only its own tokens (`DELETE /api/broker/tokens/:id`), and logs every mint and revoke to the audit log. Expired broker tokens are deleted a week after they expire.
