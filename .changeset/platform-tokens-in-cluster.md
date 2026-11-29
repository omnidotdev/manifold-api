---
"@omnidotdev/manifold-api": patch
---

Security: the registry no longer honors the tokens the platform mints for itself (registry token broker and scan tokens) on requests that arrive over the public host. They are only ever used inside the cluster, so one presented from the internet was copied out of a tenant namespace or a build; such a request is treated as anonymous, so it reads public repositories only and writes nothing. Users' own tokens work on the public host as before. A broker entry's `allowPublicHost` only lets it call the broker API there, and Manifold now warns at boot when `SCAN_REGISTRY_ENDPOINT` is the public host, where scans of private images would fail.
