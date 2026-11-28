---
"@omnidotdev/manifold-api": patch
---

Added `src/scripts/registry/copyImages.ts`, an operator tool that copies images between repositories of the registry without moving any data (a dry run unless `--apply`): each image's manifests and blobs are linked into the target repository and the image is tagged there, nothing in the source is changed, nothing is deleted or overwritten, and an image missing any blob is skipped. Fractal uses it to move tenant images to their project's own namespace.
