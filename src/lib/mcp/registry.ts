import { serverVersion, toServerResponse } from "lib/mcp/serverJson";

import type { ResolvedMcpServer, ServerList } from "lib/mcp/types";

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;

/** `GET /servers` query parameters (MCP Registry API v0.1) */
export type ListServersQuery = {
  cursor?: string;
  limit?: string;
  search?: string;
  updated_since?: string;
  version?: string;
  include_deleted?: string;
};

/** A request the registry refuses, with the HTTP status and message to send */
export class RegistryError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Opaque cursor: the name of the last server on the previous page */
const encodeCursor = (name: string): string =>
  Buffer.from(name, "utf8").toString("base64url");

const decodeCursor = (cursor: string): string => {
  const name = Buffer.from(cursor, "base64url").toString("utf8");
  if (!name.includes("/")) throw new RegistryError(400, "Invalid cursor");

  return name;
};

const parseLimit = (raw: string | undefined): number => {
  if (raw === undefined || raw === "") return DEFAULT_LIMIT;
  const limit = Number(raw);

  if (!Number.isInteger(limit) || limit < 1) {
    throw new RegistryError(400, "limit must be a positive integer");
  }

  return Math.min(limit, MAX_LIMIT);
};

const parseSince = (raw: string | undefined): number | null => {
  if (!raw) return null;
  const since = Date.parse(raw);

  if (Number.isNaN(since)) {
    throw new RegistryError(400, "updated_since must be an RFC 3339 timestamp");
  }

  return since;
};

const updatedAt = (server: ResolvedMcpServer): number =>
  Date.parse(server.updatedAt ?? server.createdAt ?? "") || 0;

/**
 * List servers: one record per server version, ordered by name. The catalog
 * holds only each server's current version, so every record is the latest and
 * `version=latest` keeps them all
 */
export const listServers = (
  servers: ResolvedMcpServer[],
  query: ListServersQuery,
): ServerList => {
  const limit = parseLimit(query.limit);
  const since = parseSince(query.updated_since);
  const after = query.cursor ? decodeCursor(query.cursor) : null;
  const search = query.search?.trim().toLowerCase();
  const version = query.version?.trim();

  const matching = [...servers]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .filter((server) => !search || server.name.toLowerCase().includes(search))
    .filter((server) => since === null || updatedAt(server) > since)
    .filter(
      (server) =>
        !version || version === "latest" || serverVersion(server) === version,
    )
    .filter((server) => after === null || server.name > after);

  const page = matching.slice(0, limit);
  const last = page.at(-1);
  const hasMore = matching.length > page.length;

  return {
    servers: page.map(toServerResponse),
    metadata: {
      count: page.length,
      ...(hasMore && last && { nextCursor: encodeCursor(last.name) }),
    },
  };
};

const findServer = (
  servers: ResolvedMcpServer[],
  name: string,
): ResolvedMcpServer => {
  const server = servers.find((candidate) => candidate.name === name);
  if (!server) throw new RegistryError(404, "Server not found");

  return server;
};

/** `GET /servers/{serverName}/versions`: every version of one server */
export const listServerVersions = (
  servers: ResolvedMcpServer[],
  name: string,
): ServerList => ({
  servers: [toServerResponse(findServer(servers, name))],
  metadata: { count: 1 },
});

/** `GET /servers/{serverName}/versions/{version}`, where `latest` is an alias */
export const getServerVersion = (
  servers: ResolvedMcpServer[],
  name: string,
  version: string,
) => {
  const server = findServer(servers, name);

  if (version !== "latest" && version !== serverVersion(server)) {
    throw new RegistryError(404, "Server version not found");
  }

  return toServerResponse(server);
};
