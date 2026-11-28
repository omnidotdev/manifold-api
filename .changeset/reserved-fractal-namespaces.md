---
"@omnidotdev/manifold-api": patch
---

The name `fractal` and every name starting with `fractal-` are now reserved: Fractal keeps each project's container images in a namespace of its own under that prefix. Reserved names are also refused when a namespace is renamed, not only when it is created, so a rename can no longer claim one. Existing namespaces are unaffected.
