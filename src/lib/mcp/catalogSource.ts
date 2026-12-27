import describeError from "lib/logging/describeError";
import namedError from "lib/logging/namedError";

import type { CatalogMcpServer, ResolvedMcpServer } from "lib/mcp/types";

/** Public MCP servers from the Omni catalog, a page at a time */
const MCP_SERVERS_QUERY = /* GraphQL */ `
  query McpRegistryServers($after: Cursor) {
    mcpServers(first: 100, after: $after, orderBy: [NAME_ASC]) {
      nodes {
        name
        title
        description
        version
        status
        auth
        remotes
        packages
        docsUrl
        repoUrl
        createdAt
        updatedAt
        product {
          slug
          name
          logo
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

/** Default time a catalog snapshot is served before it is refetched (5m) */
const DEFAULT_TTL_MS = 300_000;

/** After a failed refresh, retry this soon while serving the stale snapshot */
const RETRY_AFTER_FAILURE_MS = 30_000;

/** Upper bound on catalog pages, so a misbehaving upstream cannot loop forever */
const MAX_PAGES = 50;

const REQUEST_TIMEOUT_MS = 10_000;

const DEFAULT_NPM_REGISTRY_URL = "https://registry.npmjs.org";

type CatalogSourceOptions = {
  /** Omni catalog GraphQL endpoint (omni-api) */
  url: string;
  ttlMs?: number;
  /** npm registry used to resolve each package's latest version */
  npmRegistryUrl?: string;
  fetch?: typeof fetch;
  now?: () => number;
};

/** Read side of a namespace backed by the Omni catalog */
export type McpCatalogSource = {
  list: () => Promise<ResolvedMcpServer[]>;
};

type McpServersPage = {
  data?: {
    mcpServers?: {
      nodes?: unknown[];
      pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
    };
  };
  errors?: Array<{ message?: string }>;
};

const isString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

/** Keep only well-formed entries; a bad row must not break the whole listing */
const toCatalogServer = (node: unknown): CatalogMcpServer | null => {
  if (!node || typeof node !== "object") return null;
  const n = node as Record<string, unknown>;

  if (
    !isString(n.name) ||
    !isString(n.description) ||
    !isString(n.version) ||
    !isString(n.title)
  ) {
    return null;
  }

  return {
    name: n.name,
    title: n.title,
    description: n.description,
    version: n.version,
    status: isString(n.status) ? n.status : "active",
    auth: isString(n.auth) ? n.auth : "token",
    remotes: Array.isArray(n.remotes)
      ? (n.remotes as CatalogMcpServer["remotes"])
      : [],
    packages: Array.isArray(n.packages)
      ? (n.packages as CatalogMcpServer["packages"])
      : [],
    docsUrl: isString(n.docsUrl) ? n.docsUrl : null,
    repoUrl: isString(n.repoUrl) ? n.repoUrl : null,
    createdAt: isString(n.createdAt) ? n.createdAt : null,
    updatedAt: isString(n.updatedAt) ? n.updatedAt : null,
    product:
      n.product && typeof n.product === "object"
        ? (n.product as CatalogMcpServer["product"])
        : null,
  };
};

/** Fetch every public MCP server from the catalog */
export const fetchCatalogServers = async (
  url: string,
  fetchFn: typeof fetch = fetch,
): Promise<CatalogMcpServer[]> => {
  const servers: CatalogMcpServer[] = [];
  let after: string | null = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    const response = await fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        query: MCP_SERVERS_QUERY,
        variables: after ? { after } : {},
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw namedError(
        "CatalogRequestFailed",
        `catalog request failed (${response.status})`,
        response.status,
      );
    }

    const body = (await response.json()) as McpServersPage;

    if (body.errors?.length) {
      throw namedError(
        "CatalogQueryFailed",
        `catalog query failed: ${body.errors.map((e) => e.message).join("; ")}`,
      );
    }

    const connection = body.data?.mcpServers;

    for (const node of connection?.nodes ?? []) {
      const server = toCatalogServer(node);
      if (server) servers.push(server);
    }

    if (!connection?.pageInfo?.hasNextPage || !connection.pageInfo.endCursor) {
      return servers;
    }

    after = connection.pageInfo.endCursor;
  }

  return servers;
};

/**
 * Resolve the latest published version of every npm package, so a listing
 * names the exact version a client installs. A package whose lookup fails is
 * served without a version (the field is optional) rather than dropped
 */
export const resolvePackageVersions = async (
  servers: CatalogMcpServer[],
  fetchFn: typeof fetch = fetch,
  npmRegistryUrl = DEFAULT_NPM_REGISTRY_URL,
): Promise<ResolvedMcpServer[]> => {
  const identifiers = [
    ...new Set(
      servers.flatMap((server) =>
        server.packages
          .filter((pkg) => pkg.registryType === "npm")
          .map((pkg) => pkg.identifier),
      ),
    ),
  ];

  const resolved = await Promise.all(
    identifiers.map(async (identifier) => {
      try {
        const response = await fetchFn(
          `${npmRegistryUrl}/${identifier}/latest`,
          {
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          },
        );
        if (!response.ok) return null;
        const { version } = (await response.json()) as { version?: unknown };

        return isString(version) ? ([identifier, version] as const) : null;
      } catch {
        return null;
      }
    }),
  );

  const versions = Object.fromEntries(
    resolved.filter((entry) => entry !== null),
  );

  return servers.map((server) => ({
    ...server,
    packageVersions: Object.fromEntries(
      server.packages
        .filter((pkg) => versions[pkg.identifier])
        .map((pkg) => [pkg.identifier, versions[pkg.identifier]]),
    ),
  }));
};

/**
 * A cached, read-through view of the Omni catalog's MCP servers. The catalog
 * stays the only copy: the registry never stores these rows. A snapshot is
 * served for `ttlMs`; concurrent misses share one refresh, and when a refresh
 * fails the last good snapshot keeps being served (retried shortly after)
 */
export const createCatalogSource = ({
  url,
  ttlMs = DEFAULT_TTL_MS,
  npmRegistryUrl = DEFAULT_NPM_REGISTRY_URL,
  fetch: fetchFn = fetch,
  now = Date.now,
}: CatalogSourceOptions): McpCatalogSource => {
  let snapshot: { servers: ResolvedMcpServer[]; fetchedAt: number } | null =
    null;
  let inflight: Promise<ResolvedMcpServer[]> | null = null;

  const refresh = async () => {
    const servers = await resolvePackageVersions(
      await fetchCatalogServers(url, fetchFn),
      fetchFn,
      npmRegistryUrl,
    );
    snapshot = { servers, fetchedAt: now() };

    return servers;
  };

  return {
    list: async () => {
      if (snapshot && now() - snapshot.fetchedAt < ttlMs) {
        return snapshot.servers;
      }

      inflight ??= refresh().finally(() => {
        inflight = null;
      });

      try {
        return await inflight;
      } catch (err) {
        if (!snapshot) throw err;

        console.warn(
          "[mcp-registry] Catalog refresh failed, serving the last snapshot:",
          describeError(err),
        );
        snapshot.fetchedAt = now() - ttlMs + RETRY_AFTER_FAILURE_MS;

        return snapshot.servers;
      }
    },
  };
};
