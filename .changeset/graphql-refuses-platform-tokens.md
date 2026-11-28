---
"@omnidotdev/manifold-api": patch
---

Security: the GraphQL API no longer accepts the tokens the platform mints for registry pulls and pushes (registry token broker and scan tokens). An API token there acts for its namespace's whole organization, and these tokens live in namespaces the platform organization owns while their holders are tenant builds, so a stolen build token could have read and changed every repository, tag, and namespace of the platform organization.
