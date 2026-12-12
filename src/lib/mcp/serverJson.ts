import type {
  RegistryInput,
  RegistryPackage,
  RegistryStatus,
  ResolvedMcpServer,
  ServerJson,
  ServerResponse,
} from "lib/mcp/types";

/** server.json schema the registry serves */
export const SERVER_JSON_SCHEMA =
  "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json";

/** Registry-managed metadata key clients read status and `isLatest` from */
export const OFFICIAL_META_KEY = "io.modelcontextprotocol.registry/official";

/** Omni extension: the catalog product and sign-in method behind a server */
export const OMNI_CATALOG_META_KEY = "dev.omni/catalog";

/** Package registry base URLs by registry type */
const REGISTRY_BASE_URLS: Record<string, string> = {
  npm: "https://registry.npmjs.org",
};

/** Registry icon `src` limit */
const MAX_ICON_URL_LENGTH = 255;

/** Bearer header a `token` server needs; `oauth` servers sign in instead */
const AUTHORIZATION_HEADER: RegistryInput = {
  name: "Authorization",
  description: "Bearer access token",
  isRequired: true,
  isSecret: true,
  value: "Bearer {token}",
  variables: {
    token: {
      description: "Your access token",
      isRequired: true,
      isSecret: true,
    },
  },
};

const toIsoString = (value: string | null): string | undefined => {
  if (!value) return undefined;
  const date = new Date(value);

  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

const toStatus = (status: string): RegistryStatus =>
  status === "deprecated" ? "deprecated" : "active";

/** Repository metadata, for hosts the registry format recognizes */
const toRepository = (url: string | null): ServerJson["repository"] => {
  if (!url) return undefined;

  try {
    return new URL(url).hostname === "github.com"
      ? { url, source: "github" }
      : undefined;
  } catch {
    return undefined;
  }
};

const toIcons = (
  logo: NonNullable<ResolvedMcpServer["product"]>["logo"] | undefined,
): ServerJson["icons"] => {
  const icons: NonNullable<ServerJson["icons"]> = [];
  const png = logo?.png?.["256"];

  if (logo?.svg) {
    icons.push({ src: logo.svg, mimeType: "image/svg+xml", sizes: ["any"] });
  }
  if (png) {
    icons.push({ src: png, mimeType: "image/png", sizes: ["256x256"] });
  }

  const usable = icons.filter(
    (icon) =>
      icon.src.startsWith("https://") && icon.src.length <= MAX_ICON_URL_LENGTH,
  );

  return usable.length > 0 ? usable : undefined;
};

const toPackages = (
  server: ResolvedMcpServer,
): RegistryPackage[] | undefined => {
  if (server.packages.length === 0) return undefined;

  return server.packages.map((pkg) => {
    const version = server.packageVersions[pkg.identifier];
    const registryBaseUrl = REGISTRY_BASE_URLS[pkg.registryType];

    return {
      registryType: pkg.registryType,
      ...(registryBaseUrl && { registryBaseUrl }),
      identifier: pkg.identifier,
      ...(version && { version }),
      transport: pkg.transport,
      ...(pkg.environmentVariables?.length && {
        environmentVariables: pkg.environmentVariables,
      }),
    };
  });
};

/**
 * The server's version: the published version of its first package when one
 * is known (what a client installs and the hosted server runs), otherwise the
 * version the catalog declares
 */
export const serverVersion = (server: ResolvedMcpServer): string => {
  const [primary] = server.packages;
  const published = primary
    ? server.packageVersions[primary.identifier]
    : undefined;

  return published ?? server.version;
};

/** Build a registry `ServerResponse` from a catalog server */
export const toServerResponse = (server: ResolvedMcpServer): ServerResponse => {
  const remotes = server.remotes.map((remote) => {
    const headers = [
      ...(server.auth === "token" ? [AUTHORIZATION_HEADER] : []),
      ...(remote.headers ?? []),
    ];

    return {
      type: remote.type,
      url: remote.url,
      ...(headers.length > 0 && { headers }),
    };
  });

  const repository = toRepository(server.repoUrl);
  const icons = toIcons(server.product?.logo);
  const packages = toPackages(server);

  const serverJson: ServerJson = {
    $schema: SERVER_JSON_SCHEMA,
    name: server.name,
    title: server.title,
    description: server.description,
    version: serverVersion(server),
    ...(server.docsUrl && { websiteUrl: server.docsUrl }),
    ...(repository && { repository }),
    ...(icons && { icons }),
    ...(remotes.length > 0 && { remotes }),
    ...(packages && { packages }),
  };

  const publishedAt = toIsoString(server.createdAt);
  const updatedAt = toIsoString(server.updatedAt) ?? publishedAt;

  return {
    server: serverJson,
    _meta: {
      [OFFICIAL_META_KEY]: {
        status: toStatus(server.status),
        ...(publishedAt && { publishedAt }),
        ...(updatedAt && { updatedAt }),
        // the catalog carries one version per server: the current one
        isLatest: true,
      },
      [OMNI_CATALOG_META_KEY]: {
        ...(server.product && { product: server.product.slug }),
        auth: server.auth,
      },
    },
  };
};
