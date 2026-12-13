# Manifold API

Universal artifact registry for containers, Cargo crates, schemas, and WASM modules.

## Architecture

- **Runtime**: [Bun](https://bun.sh) + [Elysia](https://elysiajs.com)
- **Database**: PostgreSQL via [Drizzle ORM](https://orm.drizzle.team)
- **GraphQL**: [Grafast](https://grafast.org) + [GraphQL Yoga](https://the-guild.dev/graphql/yoga-server)
- **Storage**: Pluggable blob storage (filesystem or S3-compatible)

## API Surface

| Protocol | Base Path | Purpose |
|----------|-----------|---------|
| GraphQL | `/graphql` | Schema management, namespace/repo CRUD, tokens |
| OCI Distribution v2 | `/v2/` | Container image push/pull |
| Cargo Registry | `/cargo/:namespace/` | `cargo publish`, `cargo install` |
| REST | `/api/` | API token management, the registry token broker (`/api/broker/tokens`) |
| MCP Registry | `/mcp/:namespace/` | MCP server discovery (registry API `v0.1`, also `v0`) |

## Quick Start

```bash
cp .env.local.template .env.local
# Edit .env.local with your database URL and settings
bun install
bun db:migrate
bun dev
```

## Environment Variables

See `.env.local.template` for all available configuration options with descriptions.

### Required

| Variable | Description |
|----------|-------------|
| `DATABASE_URL` | PostgreSQL connection string |
| `CORS_ALLOWED_ORIGINS` | Comma-separated allowed origins |

### Optional

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `4000` | Server port |
| `HOST` | `0.0.0.0` | Bind address |
| `AUTH_BASE_URL` | `https://localhost:8000` | Gatekeeper auth service URL |
| `PROTECT_ROUTES` | `false` | Require authentication for GraphQL |
| `BLOB_STORAGE_BACKEND` | `fs` | Storage backend (`fs` or `s3`) |
| `BLOB_STORAGE_DIR` | `.blobs` | Filesystem storage directory |
| `FEDERATION_ENABLED` | `false` | Enable federation proxy |
| `AUTHZ_SERVICE_KEY` | unset | Warden service key, required whenever `AUTHZ_API_URL` is set: it authenticates every Warden permission check (unset, namespace and repository deletion and token minting are always denied), and opens the `/admin/federation` routes to Omni staff (unset, they refuse every request) |
| `AUTH_AUDIENCE` | unset | Audience a JWT access token must name to reach `/admin/federation` (unset, only opaque access tokens are accepted there) |
| `MCP_CATALOG_URL` | `https://api.omni.dev/graphql` | Omni catalog GraphQL endpoint whose public MCP servers back the `MCP_CATALOG_NAMESPACE` registry (empty disables it) |
| `MCP_CATALOG_NAMESPACE` | `omni` | Namespace the catalog's MCP servers are served under |
| `MCP_CATALOG_TTL_MS` | `300000` | How long a catalog snapshot is served before refetching |
| `REGISTRY_TOKEN_BROKERS` | `[]` | Platform identities that may provision namespaces under a prefix and mint short-lived read or single-repository write tokens for them, plus read tokens for exactly one of the platform repositories they list as shared (see `.env.local.template`) |

## Development

```bash
bun dev          # Start dev server with hot reload
bun test         # Run test suite
bun lint         # Lint with Biome
bun knip         # Check for unused code/deps
bun db:generate  # Generate new migration
bun db:migrate   # Apply pending migrations
```

## Deployment

```bash
docker build -t manifold-api .
docker run -p 4000:4000 --env-file .env.production manifold-api
```

Runs migrations automatically on startup via `bun run start`.

## Cargo Registry

Configure Cargo to use Manifold:

```toml
# .cargo/config.toml
[registries.manifold]
index = "sparse+https://manifold.omni.dev/cargo/<namespace>/index/"
token = "mf_..."
```

```bash
cargo publish --registry manifold
cargo add --registry manifold <crate>
```

## MCP Registry

Each namespace is its own [MCP Registry](https://github.com/modelcontextprotocol/registry), read through the standard registry API, so any MCP client that browses a registry can point at `https://<host>/mcp/<namespace>`:

| Endpoint | Purpose |
|----------|---------|
| `GET /mcp/:namespace/v0.1/servers` | List servers (`cursor`, `limit`, `search`, `updated_since`, `version`) |
| `GET /mcp/:namespace/v0.1/servers/{serverName}/versions` | List a server's versions |
| `GET /mcp/:namespace/v0.1/servers/{serverName}/versions/{version}` | Read one version (`latest` for the current one) |

Server names carry a slash (`dev.omni/fractal`); send it URL-encoded (`dev.omni%2Ffractal`) or as is. The same routes are served under `v0`.

The `omni` namespace is a read-through view of the Omni catalog's public MCP servers (`MCP_CATALOG_URL`): the catalog stays the only copy, so a server listed or retired there shows up here within `MCP_CATALOG_TTL_MS`. Package versions are resolved from npm, and when the catalog is unreachable the last snapshot keeps being served.

## License

The code in this repository is licensed under Apache 2.0, &copy; [Omni LLC](https://omni.dev). See [LICENSE.md](LICENSE.md) for more information.
