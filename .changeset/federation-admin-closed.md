---
"@omnidotdev/manifold-api": patch
---

Close the federation admin routes: they accepted any bearer token, so they now refuse every request until they verify an Omni staff identity
