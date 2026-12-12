import { describe, expect, mock, test } from "bun:test";

import {
  createCatalogSource,
  fetchCatalogServers,
  resolvePackageVersions,
} from "lib/mcp/catalogSource";
import {
  RegistryError,
  getServerVersion,
  listServerVersions,
  listServers,
} from "lib/mcp/registry";
import { createMcpRegistryRouter } from "lib/mcp/router";
import {
  OFFICIAL_META_KEY,
  OMNI_CATALOG_META_KEY,
  SERVER_JSON_SCHEMA,
  toServerResponse,
} from "lib/mcp/serverJson";

import type { McpCatalogSource } from "lib/mcp/catalogSource";
import type { ResolvedMcpServer } from "lib/mcp/types";

const LOGO = "https://catalog-assets.example.test/logos/fractal/abc/mark.svg";

const server = (
  overrides: Partial<ResolvedMcpServer> = {},
): ResolvedMcpServer => ({
  name: "dev.omni/fractal",
  title: "Fractal",
  description: "Deploy and manage apps",
  version: "0.2.0",
  status: "active",
  auth: "oauth",
  remotes: [{ type: "streamable-http", url: "https://mcp.example.test/mcp" }],
  packages: [],
  docsUrl: "https://docs.example.test/fractal/mcp",
  repoUrl: null,
  createdAt: "2026-12-01T00:00:00.000000+00:00",
  updatedAt: "2026-12-05T00:00:00.000000+00:00",
  product: {
    slug: "fractal",
    name: "Fractal",
    logo: { svg: LOGO, png: { "256": LOGO.replace(".svg", "-256.png") } },
  },
  packageVersions: {},
  ...overrides,
});

const runa = server({
  name: "dev.omni/runa",
  title: "Runa",
  version: "0.1.0",
  repoUrl: "https://github.com/omnidotdev/runa-mcp",
  packages: [
    {
      registryType: "npm",
      identifier: "@omnidotdev/runa-mcp",
      transport: { type: "stdio" },
      environmentVariables: [
        { name: "RUNA_API_TOKEN", isRequired: true, isSecret: true },
      ],
    },
  ],
  packageVersions: { "@omnidotdev/runa-mcp": "0.1.1" },
  updatedAt: "2026-12-10T00:00:00.000000+00:00",
});

const halo = server({
  name: "dev.omni/halo",
  title: "Halo",
  version: "1.0.0",
  auth: "token",
  remotes: [
    {
      type: "streamable-http",
      url: "https://api.example.test/mcp",
      headers: [{ name: "X-Store-Slug", isRequired: true }],
    },
  ],
});

describe("server.json", () => {
  test("an OAuth server lists its remote with no credential header", () => {
    const { server: json, _meta } = toServerResponse(server());

    expect(json).toMatchObject({
      $schema: SERVER_JSON_SCHEMA,
      name: "dev.omni/fractal",
      version: "0.2.0",
      websiteUrl: "https://docs.example.test/fractal/mcp",
      remotes: [{ type: "streamable-http", url: "https://mcp.example.test/mcp" }],
    });
    expect(json.remotes?.[0]).not.toHaveProperty("headers");
    expect(json).not.toHaveProperty("packages");
    expect(json).not.toHaveProperty("repository");
    expect(json.icons?.map((icon) => icon.mimeType)).toEqual([
      "image/svg+xml",
      "image/png",
    ]);
    expect(_meta[OFFICIAL_META_KEY]).toEqual({
      status: "active",
      publishedAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-05T00:00:00.000Z",
      isLatest: true,
    });
    expect(_meta[OMNI_CATALOG_META_KEY]).toEqual({
      product: "fractal",
      auth: "oauth",
    });
  });

  test("a token server asks for a bearer header ahead of its own headers", () => {
    const headers = toServerResponse(halo).server.remotes?.[0]?.headers;

    expect(headers?.map((header) => header.name)).toEqual([
      "Authorization",
      "X-Store-Slug",
    ]);
    expect(headers?.[0]).toMatchObject({ isRequired: true, isSecret: true });
  });

  test("a package carries its published version, which the server reports", () => {
    const { server: json } = toServerResponse(runa);

    expect(json.version).toBe("0.1.1");
    expect(json.repository).toEqual({
      url: "https://github.com/omnidotdev/runa-mcp",
      source: "github",
    });
    expect(json.packages).toEqual([
      {
        registryType: "npm",
        registryBaseUrl: "https://registry.npmjs.org",
        identifier: "@omnidotdev/runa-mcp",
        version: "0.1.1",
        transport: { type: "stdio" },
        environmentVariables: [
          { name: "RUNA_API_TOKEN", isRequired: true, isSecret: true },
        ],
      },
    ]);
  });

  test("an unresolved package keeps the catalog version and omits its own", () => {
    const { server: json } = toServerResponse({ ...runa, packageVersions: {} });

    expect(json.version).toBe("0.1.0");
    expect(json.packages?.[0]).not.toHaveProperty("version");
  });

  test("a deprecated server is reported as deprecated", () => {
    const { _meta } = toServerResponse(server({ status: "deprecated" }));

    expect(_meta[OFFICIAL_META_KEY]).toMatchObject({ status: "deprecated" });
  });
});

describe("listing", () => {
  const all = [server(), runa, halo];
  const names = (list: ReturnType<typeof listServers>) =>
    list.servers.map((entry) => entry.server.name);

  test("orders servers by name", () => {
    expect(names(listServers(all, {}))).toEqual([
      "dev.omni/fractal",
      "dev.omni/halo",
      "dev.omni/runa",
    ]);
  });

  test("pages with an opaque cursor", () => {
    const first = listServers(all, { limit: "2" });

    expect(names(first)).toEqual(["dev.omni/fractal", "dev.omni/halo"]);
    expect(first.metadata.count).toBe(2);
    expect(first.metadata.nextCursor).toBeString();

    const second = listServers(all, {
      limit: "2",
      cursor: first.metadata.nextCursor,
    });

    expect(names(second)).toEqual(["dev.omni/runa"]);
    expect(second.metadata.nextCursor).toBeUndefined();
  });

  test("filters by name, update time, and version", () => {
    expect(names(listServers(all, { search: "RUN" }))).toEqual([
      "dev.omni/runa",
    ]);
    expect(
      names(listServers(all, { updated_since: "2026-12-06T00:00:00Z" })),
    ).toEqual(["dev.omni/runa"]);
    expect(names(listServers(all, { version: "1.0.0" }))).toEqual([
      "dev.omni/halo",
    ]);
    expect(listServers(all, { version: "latest" }).servers).toHaveLength(3);
  });

  test("refuses malformed parameters", () => {
    for (const query of [
      { limit: "0" },
      { limit: "ten" },
      { updated_since: "yesterday" },
      { cursor: "not-a-cursor" },
    ]) {
      expect(() => listServers(all, query)).toThrow(RegistryError);
    }
  });

  test("reads one server's versions, with latest as an alias", () => {
    expect(listServerVersions(all, "dev.omni/runa").metadata.count).toBe(1);
    expect(
      getServerVersion(all, "dev.omni/runa", "latest").server.version,
    ).toBe("0.1.1");
    expect(
      getServerVersion(all, "dev.omni/runa", "0.1.1").server.name,
    ).toBe("dev.omni/runa");
    expect(() => getServerVersion(all, "dev.omni/runa", "9.9.9")).toThrow(
      "Server version not found",
    );
    expect(() => listServerVersions(all, "dev.omni/nope")).toThrow(
      "Server not found",
    );
  });
});

describe("catalog source", () => {
  const catalogNode = {
    name: "dev.omni/runa",
    title: "Runa",
    description: "Plan work",
    version: "0.1.0",
    status: "active",
    auth: "oauth",
    remotes: [{ type: "streamable-http", url: "https://mcp.example.test/mcp" }],
    packages: [
      {
        registryType: "npm",
        identifier: "@omnidotdev/runa-mcp",
        transport: { type: "stdio" },
      },
    ],
    docsUrl: null,
    repoUrl: null,
    createdAt: null,
    updatedAt: null,
    product: { slug: "runa", name: "Runa", logo: null },
  };

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const fakeFetch = (handler: (url: string, init?: RequestInit) => Response) =>
    mock(async (input: string | URL | Request, init?: RequestInit) =>
      handler(String(input), init),
    ) as unknown as typeof fetch & ReturnType<typeof mock>;

  test("reads every page and drops malformed rows", async () => {
    const fetchFn = fakeFetch((_url, init) => {
      const { variables } = JSON.parse(String(init?.body)) as {
        variables: { after?: string };
      };

      return variables.after
        ? json({
            data: {
              mcpServers: {
                nodes: [{ ...catalogNode, name: "dev.omni/zeta" }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          })
        : json({
            data: {
              mcpServers: {
                nodes: [catalogNode, { name: "broken" }],
                pageInfo: { hasNextPage: true, endCursor: "c1" },
              },
            },
          });
    });

    const servers = await fetchCatalogServers("https://catalog.test", fetchFn);

    expect(servers.map((s) => s.name)).toEqual([
      "dev.omni/runa",
      "dev.omni/zeta",
    ]);
  });

  test("fails on a GraphQL error", async () => {
    const fetchFn = fakeFetch(() => json({ errors: [{ message: "boom" }] }));

    await expect(
      fetchCatalogServers("https://catalog.test", fetchFn),
    ).rejects.toThrow("boom");
  });

  test("resolves npm versions and tolerates a failed lookup", async () => {
    const fetchFn = fakeFetch((url) =>
      url.endsWith("/@omnidotdev/runa-mcp/latest")
        ? json({ version: "0.1.1" })
        : json({}, 404),
    );
    const [ok] = await resolvePackageVersions(
      [catalogNode as never],
      fetchFn,
      "https://npm.test",
    );
    const [missing] = await resolvePackageVersions(
      [
        {
          ...catalogNode,
          packages: [
            {
              registryType: "npm",
              identifier: "@omnidotdev/gone",
              transport: { type: "stdio" },
            },
          ],
        } as never,
      ],
      fetchFn,
      "https://npm.test",
    );

    expect(ok?.packageVersions).toEqual({ "@omnidotdev/runa-mcp": "0.1.1" });
    expect(missing?.packageVersions).toEqual({});
  });

  test("caches a snapshot and serves it when a refresh fails", async () => {
    let clock = 0;
    let catalogUp = true;
    const fetchFn = fakeFetch((url) => {
      if (url.startsWith("https://npm.test")) return json({ version: "0.1.1" });
      if (!catalogUp) return json({}, 502);

      return json({
        data: {
          mcpServers: {
            nodes: [catalogNode],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      });
    });
    const source = createCatalogSource({
      url: "https://catalog.test",
      npmRegistryUrl: "https://npm.test",
      ttlMs: 1000,
      fetch: fetchFn,
      now: () => clock,
    });

    await source.list();
    await source.list();
    // one catalog page and one npm lookup, then served from the snapshot
    expect(fetchFn).toHaveBeenCalledTimes(2);

    clock = 5000;
    catalogUp = false;
    const stale = await source.list();

    expect(stale.map((s) => s.name)).toEqual(["dev.omni/runa"]);
  });

  test("fails when the catalog is down and nothing is cached", async () => {
    const source = createCatalogSource({
      url: "https://catalog.test",
      fetch: fakeFetch(() => json({}, 502)),
    });

    await expect(source.list()).rejects.toThrow("502");
  });
});

describe("registry routes", () => {
  const source: McpCatalogSource = { list: async () => [server(), runa, halo] };
  const router = createMcpRegistryRouter({ sources: { omni: source } });

  const get = async (path: string) => {
    const res = await router.handle(new Request(`http://localhost${path}`));

    return { status: res.status, body: (await res.json()) as never };
  };

  test("lists a namespace's servers on v0.1 and v0", async () => {
    for (const version of ["v0.1", "v0"]) {
      const { status, body } = await get(`/mcp/omni/${version}/servers?limit=1`);

      expect(status).toBe(200);
      expect(body).toMatchObject({
        servers: [{ server: { name: "dev.omni/fractal" } }],
        metadata: { count: 1 },
      });
    }
  });

  test("reads a server by encoded or raw name", async () => {
    const encoded = await get(
      "/mcp/omni/v0.1/servers/dev.omni%2Fruna/versions/latest",
    );
    const raw = await get("/mcp/omni/v0.1/servers/dev.omni/runa/versions/0.1.1");
    const versions = await get(
      "/mcp/omni/v0.1/servers/dev.omni%2Fhalo/versions",
    );

    expect(encoded.status).toBe(200);
    expect(encoded.body).toMatchObject({ server: { version: "0.1.1" } });
    expect(raw.status).toBe(200);
    expect(versions.body).toMatchObject({
      servers: [{ server: { name: "dev.omni/halo" } }],
    });
  });

  test("answers 404 for unknown servers, namespaces, and API versions", async () => {
    for (const path of [
      "/mcp/omni/v0.1/servers/dev.omni%2Fnope/versions/latest",
      "/mcp/acme/v0.1/servers",
      "/mcp/omni/v9/servers",
      "/mcp/omni/v0.1/servers/dev.omni%2Fruna",
    ]) {
      expect((await get(path)).status).toBe(404);
    }
  });

  test("answers 400 for a bad parameter and 503 when the catalog is down", async () => {
    const down = createMcpRegistryRouter({
      sources: {
        omni: {
          list: async () => {
            throw new Error("upstream unavailable");
          },
        },
      },
    });
    const res = await down.handle(
      new Request("http://localhost/mcp/omni/v0.1/servers"),
    );

    expect((await get("/mcp/omni/v0.1/servers?limit=-1")).status).toBe(400);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: "Registry temporarily unavailable",
    });
  });
});
