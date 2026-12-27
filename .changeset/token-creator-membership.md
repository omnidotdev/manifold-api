---
"@omnidotdev/manifold-api": patch
---

Stop API tokens from outliving their creator's place in the workspace. Every use of an `mf_` token now checks that the person who minted it is still a member of the namespace's workspace, with a role that covers what the token does: a member's tokens can read and write, and only an admin's or owner's tokens keep admin scope. A member who leaves loses every token they minted for the workspace, and a demoted admin's admin tokens act as write tokens. Removing a member also deactivates their tokens for that workspace once the identity provider's event arrives.
