/**
 * MCP Registry types (server.json schema 2025-12-11, registry API v0.1).
 * @see https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/api/openapi.yaml
 */

/** A header or environment variable a client supplies (`KeyValueInput`) */
type RegistryInput = {
  name: string;
  description?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  value?: string;
  variables?: Record<
    string,
    { description?: string; isRequired?: boolean; isSecret?: boolean }
  >;
};

/** A hosted endpoint (`RemoteTransport`) */
type RegistryRemote = {
  type: "streamable-http" | "sse";
  url: string;
  headers?: RegistryInput[];
};

/** An installable package (`Package`) */
type RegistryPackage = {
  registryType: string;
  registryBaseUrl?: string;
  identifier: string;
  version?: string;
  transport: { type: "stdio" };
  environmentVariables?: RegistryInput[];
};

type RegistryIcon = {
  src: string;
  mimeType?: "image/png" | "image/svg+xml";
  sizes?: string[];
};

/** `ServerDetail`: a server's `server.json` */
type ServerJson = {
  $schema: string;
  name: string;
  title?: string;
  description: string;
  version: string;
  websiteUrl?: string;
  repository?: { url: string; source: string };
  icons?: RegistryIcon[];
  remotes?: RegistryRemote[];
  packages?: RegistryPackage[];
};

/** Lifecycle status a registry reports for a server version */
type RegistryStatus = "active" | "deprecated" | "deleted";

/** `ServerResponse`: a server plus registry-managed metadata */
type ServerResponse = {
  server: ServerJson;
  _meta: Record<string, unknown>;
};

/** `ServerList` */
type ServerList = {
  servers: ServerResponse[];
  metadata: { count: number; nextCursor?: string };
};

/**
 * One server as the Omni catalog serves it (omni-api `mcpServers`). Remotes
 * and packages are already in `server.json` shape, minus what the registry
 * derives: the Authorization header, package versions, and icons
 */
type CatalogMcpServer = {
  name: string;
  title: string;
  description: string;
  version: string;
  status: string;
  auth: string;
  remotes: RegistryRemote[];
  packages: Omit<RegistryPackage, "version" | "registryBaseUrl">[];
  docsUrl: string | null;
  repoUrl: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  product: {
    slug: string;
    name: string;
    logo: { svg?: string; png?: Record<string, string> } | null;
  } | null;
};

/** A catalog server with the package versions the registry resolved */
type ResolvedMcpServer = CatalogMcpServer & {
  /** Latest published version per package identifier */
  packageVersions: Record<string, string>;
};

export type {
  CatalogMcpServer,
  RegistryInput,
  RegistryPackage,
  RegistryStatus,
  ResolvedMcpServer,
  ServerJson,
  ServerList,
  ServerResponse,
};
