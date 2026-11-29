---
"@omnidotdev/manifold-api": patch
---

A registry token's last-used time now moves only when the token actually authorized a registry request. Before, it moved on every request that presented the token, refused ones included, so a token the registry kept refusing looked in use (kubelet, for one, offers its most specific credential first and silently falls back to the next one).
