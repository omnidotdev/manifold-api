---
"@omnidotdev/manifold-api": minor
---

Reopen the federation admin routes (`/admin/federation/*`) to Omni staff. A caller needs a verified Gatekeeper access token whose user is on the Omni staff list in Warden. Set `AUTHZ_SERVICE_KEY` (with `AUTHZ_API_URL`) to enable them; without it they keep refusing every request. Optionally set `AUTH_AUDIENCE` to accept JWT access tokens minted for this API. Manual vetting decisions now record the staff member's id instead of `admin`
