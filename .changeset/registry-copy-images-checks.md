---
"@omnidotdev/manifold-api": patch
---

`copyImages.ts` now requires `--org` and copies only into namespaces of that organization under the target prefix (`--target-prefix`, default `fractal-`), skips an image whose tag the target already uses for another image instead of leaving an untagged copy, and keeps each copied tag's original timestamps so tag retention does not treat old copies as new pushes.
