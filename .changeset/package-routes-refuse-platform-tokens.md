---
"@omnidotdev/manifold-api": patch
---

Security: the npm, Cargo, PyPI, WASM, schema, and webhook routes no longer accept the tokens the platform mints for container pulls and pushes. One of them could otherwise publish any package of its namespace, or manage the platform organization's webhooks and receive every one of its push events. Container registry routes still take them; tokens users create are unaffected.
