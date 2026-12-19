---
"@omnidotdev/manifold-api": patch
---

Manifold now accepts only EdDSA-signed sign-in tokens, matching Omni's identity service. Rate limits now use the client address the proxy recorded, so they can't be dodged by rewriting forwarded headers.
