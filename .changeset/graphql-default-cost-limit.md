---
"@omnidotdev/manifold-api": patch
---

Expensive GraphQL queries are now refused even when no cost limit is configured: the API falls back to a default limit instead of accepting every query.
