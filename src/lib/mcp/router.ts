import { Elysia } from "elysia";

import {
  MCP_CATALOG_NAMESPACE,
  MCP_CATALOG_TTL_MS,
  MCP_CATALOG_URL,
} from "lib/config/env.config";
import describeError from "lib/logging/describeError";
import { createCatalogSource } from "lib/mcp/catalogSource";
import {
  RegistryError,
  getServerVersion,
  listServerVersions,
  listServers,
} from "lib/mcp/registry";

import type { McpCatalogSource } from "lib/mcp/catalogSource";
import type { ListServersQuery } from "lib/mcp/registry";

/** Registry API versions served; both share the same behavior */
const API_VERSIONS = new Set(["v0", "v0.1"]);

/** How long clients and proxies may cache a registry response */
const CACHE_CONTROL = "public, max-age=60";

type HandlerSet = {
  status?: number | string;
  headers: Record<string, string | number>;
};

type McpRegistryRouterOptions = {
  /** Namespaces served from a catalog source, keyed by namespace name */
  sources: Record<string, McpCatalogSource>;
};

/**
 * Split the path after `/servers/` into a server name and optional version.
 * Names carry a slash (`dev.omni/fractal`), which clients send encoded
 * (`%2F`) or raw, so the path is parsed by hand rather than by route params
 */
const parseServerPath = (
  tail: string,
): { name: string; version: string | null } => {
  try {
    if (tail.endsWith("/versions")) {
      return {
        name: decodeURIComponent(tail.slice(0, -"/versions".length)),
        version: null,
      };
    }

    const match = /^(.+)\/versions\/([^/]+)$/.exec(tail);
    if (match?.[1] && match[2]) {
      return {
        name: decodeURIComponent(match[1]),
        version: decodeURIComponent(match[2]),
      };
    }
  } catch {
    // malformed percent-encoding falls through to not found
  }

  throw new RegistryError(404, "Not found");
};

/**
 * Run a registry handler: resolve the namespace's source, map refusals to
 * their status, and report an unreachable catalog as a 503 without detail
 */
const respond = async <T>(
  sources: McpRegistryRouterOptions["sources"],
  params: { namespace: string; apiVersion: string },
  set: HandlerSet,
  handle: (source: McpCatalogSource) => Promise<T>,
): Promise<T | { error: string }> => {
  try {
    const source = sources[params.namespace];

    if (!source || !API_VERSIONS.has(params.apiVersion)) {
      throw new RegistryError(404, "Registry not found");
    }

    const result = await handle(source);
    set.headers["cache-control"] = CACHE_CONTROL;

    return result;
  } catch (err) {
    if (err instanceof RegistryError) {
      set.status = err.status;

      return { error: err.message };
    }

    console.error("[mcp-registry] Request failed:", describeError(err));
    set.status = 503;

    return { error: "Registry temporarily unavailable" };
  }
};

/**
 * MCP Registry read API (generic registry API v0.1, also served as v0).
 *
 * Each namespace is its own registry, so a client points at
 * `/mcp/<namespace>` and reads:
 * - `GET /mcp/:namespace/v0.1/servers`
 * - `GET /mcp/:namespace/v0.1/servers/{serverName}/versions`
 * - `GET /mcp/:namespace/v0.1/servers/{serverName}/versions/{version|latest}`
 *
 * @see https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/api/generic-registry-api.md
 */
export const createMcpRegistryRouter = ({
  sources,
}: McpRegistryRouterOptions) =>
  new Elysia({ prefix: "/mcp" })
    .get("/:namespace/:apiVersion/servers", ({ params, query, set }) =>
      respond(sources, params, set as HandlerSet, async (source) =>
        listServers(await source.list(), query as ListServersQuery),
      ),
    )
    .get("/:namespace/:apiVersion/servers/*", ({ params, request, set }) =>
      respond(sources, params, set as HandlerSet, async (source) => {
        const { pathname } = new URL(request.url);
        const marker = `/${params.apiVersion}/servers/`;
        const tail = pathname.slice(pathname.indexOf(marker) + marker.length);
        const { name, version } = parseServerPath(tail);
        const servers = await source.list();

        return version === null
          ? listServerVersions(servers, name)
          : getServerVersion(servers, name, version);
      }),
    );

/** Namespaces backed by the Omni catalog (none when `MCP_CATALOG_URL` is empty) */
const catalogSources: Record<string, McpCatalogSource> = MCP_CATALOG_URL
  ? {
      [MCP_CATALOG_NAMESPACE]: createCatalogSource({
        url: MCP_CATALOG_URL,
        ttlMs: Number(MCP_CATALOG_TTL_MS) || undefined,
      }),
    }
  : {};

if (!MCP_CATALOG_URL) {
  console.warn("MCP_CATALOG_URL not set, catalog MCP registry disabled");
}

const mcpRegistryRouter = createMcpRegistryRouter({ sources: catalogSources });

export default mcpRegistryRouter;
