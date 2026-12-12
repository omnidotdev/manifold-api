---
"@omnidotdev/manifold-api": minor
---

Serve Omni's MCP servers through a standard MCP Registry at `/mcp/omni`

Manifold now speaks the MCP Registry read API (`v0.1`, also `v0`): `GET /mcp/<namespace>/v0.1/servers` lists servers with cursor paging, name search, `updated_since` and `version` filters, and `/servers/{name}/versions[/{version|latest}]` reads one server, so any MCP client that browses a registry can add Manifold by URL. The `omni` namespace lists Omni's public MCP servers straight from the product catalog, with each package's published version and the sign-in each server expects. Set `MCP_CATALOG_URL` empty to turn it off on a self-hosted instance.
