---
"@omnidotdev/manifold-api": patch
---

Tag retention no longer deletes an image that anything in the cluster still uses. Before, it protected only images that Fractal services had deployed by digest, so images referenced by tag (such as platform components) could be pruned while still running. A pod moved to another node then could not pull its image. Retention now also skips any image named by a workload, its rollback history, or a running pod, whether by tag or by digest, and blob cleanup keeps the layers of any image in use even after its tag moved. If the cluster's workloads cannot be read, both skip that run instead of deleting blind.
