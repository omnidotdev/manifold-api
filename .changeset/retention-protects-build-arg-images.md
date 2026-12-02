---
"@omnidotdev/manifold-api": patch
---

Tag retention and blob cleanup no longer delete an image that a Fractal service builds from. A service can pass another registry image to its build as a build arg (for example a binary its Dockerfile copies out of an image built by another service), and no pod ever runs that image, so retention treated it as unused and pruned it once newer tags pushed it out, which broke the next build. Any image named in a FractalService's build args, by digest or by tag, is now kept like a deployed image.
