---
"@omnidotdev/manifold-api": patch
---

Server logs no longer record API token hashes or package details when a database query fails. Failures in token sign-in, vulnerability scans, cleanup jobs, and GraphQL requests are logged by their message and the database's own error, without the query's values.
