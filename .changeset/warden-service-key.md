---
"@omnidotdev/manifold-api": patch
---

Workspace admins can delete namespaces and repositories and create API tokens again. Manifold now authenticates its permission checks with its service key, which it previously left out, so every admin role check was refused
