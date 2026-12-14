import { readFileSync } from "node:fs";

import { cors } from "@elysiajs/cors";
import { yoga } from "@elysiajs/graphql-yoga";
import { useOpenTelemetry } from "@envelop/opentelemetry";
import { useParserCache } from "@envelop/parser-cache";
import { useValidationCache } from "@envelop/validation-cache";
import { useDisableIntrospection } from "@graphql-yoga/plugin-disable-introspection";
import { trace } from "@opentelemetry/api";
import { sql } from "drizzle-orm";
import { Elysia } from "elysia";
import { rateLimit } from "elysia-rate-limit";
import { useGrafast } from "grafast/envelop";
import { makeSchema } from "postgraphile";
import webhooks from "webhooks";

import { brokerApi, oidcApi, pluginsApi, tokensApi } from "lib/api";
import cargoRouter from "lib/cargo/router";
import appConfig from "lib/config/app.config";
import {
  CORS_ALLOWED_ORIGINS,
  FEDERATION_ENABLED,
  PORT,
  isDevEnv,
  isProdEnv,
  maintenanceAllowedNamespaces,
  maxRequestBodyBytes,
  oidcTrustedPublishers,
  protectRoutes,
} from "lib/config/env.config";
import { createGraphilePreset } from "lib/config/graphile.config";
import { dbPool, pgPool } from "lib/db";
import ensureDatabase from "lib/db/ensureDatabase";
import federationRouter from "lib/federation/router";
import { startFederationSync } from "lib/federation/sync";
import createGraphqlContext from "lib/graphql/createGraphqlContext";
import {
  armorPlugin,
  createAuditLogPlugin,
  createAuthenticationPlugin,
  createBillingPlugin,
  createMutationScopePlugin,
  createScopeEnforcementPlugin,
} from "lib/graphql/plugins";
import {
  startBlobGc,
  startEphemeralTokenPrune,
  startSessionCleanup,
  startTagRetention,
  startVulnerabilityScans,
} from "lib/jobs";
import { safeYogaLogger } from "lib/logging/logSafeError";
import mcpRegistryRouter from "lib/mcp/router";
import { clientRateLimitKey } from "lib/middleware/clientKey";
import npmRouter from "lib/npm/router";
import { ociRouter } from "lib/oci";
import { seedTrustedPublishers } from "lib/oidc/seed";
import { flags } from "lib/providers";
import pypiRouter from "lib/pypi/router";
import schemasRouter from "lib/schemas/router";
import { storage } from "lib/storage";
import { checkStorageStatus } from "lib/storage/health";
import wasmRouter from "lib/wasm/router";
import webRouter from "lib/web/router";
import webhooksRouter from "lib/webhooks/router";

const commit = (() => {
  try {
    return readFileSync("/app/.git-sha", "utf-8").trim();
  } catch {
    return "unknown";
  }
})();

// Fail closed in production: the GraphQL org-scope read filter only engages
// when auth is required, so a prod deployment with PROTECT_ROUTES unset would
// serve tenant data unscoped. Refuse to boot rather than run open
if (isProdEnv && !protectRoutes) {
  console.error(
    "[Server] PROTECT_ROUTES must be 'true' in production; refusing to boot with GraphQL tenant isolation disabled",
  );
  process.exit(1);
}

// ensure database exists before starting
await ensureDatabase();

// Build the GraphQL schema at boot via makeSchema (not a pre-compiled
// executable schema) so the org-scope plan wrappers run as plain closures
const { schema } = await makeSchema(createGraphilePreset());

// Apply declarative OIDC trusted-publisher bindings (GitOps-managed via config)
if (oidcTrustedPublishers.length > 0) {
  const { seeded, skipped } = await seedTrustedPublishers(
    dbPool,
    oidcTrustedPublishers,
  );
  // biome-ignore lint/suspicious/noConsole: root logging
  console.log(
    `OIDC trusted publishers applied: ${seeded} seeded, ${skipped} skipped`,
  );
}

// Start background cleanup of expired upload sessions
const cleanupTimer = startSessionCleanup();

// Start background garbage collection of orphaned blobs
const gcTimer = startBlobGc();

// Start tag retention enforcement (prunes old tags, GC cleans up the orphaned blobs)
const retentionTimer = startTagRetention();

// Start the vulnerability-scan worker (inert unless SCAN_ENABLED)
const scanTimer = startVulnerabilityScans();

// Start pruning of expired platform-minted tokens (brokered registry tokens)
const tokenPruneTimer = startEphemeralTokenPrune();

// Start federation sync if enabled
const federationSyncTimer =
  FEDERATION_ENABLED === "true" ? startFederationSync() : null;

/**
 * Elysia server.
 */
const app = new Elysia({
  serve: {
    // Global ceiling on any request body (default 10 GiB, `MAX_REQUEST_BODY_BYTES`).
    // Blob-upload writes are streamed straight to storage (see the parser hook
    // in lib/oci/router.ts), never buffered into RAM, and are additionally
    // bounded by the org's remaining storage quota as they stream, so this is
    // a safety ceiling on a single body, not a memory budget or a plan limit.
    // Bun enforces it incrementally as the body streams, so a multi-GB layer
    // uploads without OOMing the process
    maxRequestBodySize: maxRequestBodyBytes,
    ...(isDevEnv && {
      // https://elysiajs.com/patterns/configuration#serve-tls
      // https://bun.sh/guides/http/tls
      // NB: Elysia (and Bun) trust the well-known CA list curated by Mozilla (https://wiki.mozilla.org/CA/Included_Certificates), but they can be customized here if needed (`tls.ca` option)
      tls: {
        certFile: "cert.pem",
        keyFile: "key.pem",
      },
    }),
  },
})
  // security headers
  .onAfterHandle(({ set }) => {
    set.headers["X-Content-Type-Options"] = "nosniff";
    set.headers["X-Frame-Options"] = "DENY";
    set.headers["X-XSS-Protection"] = "1; mode=block";
    set.headers["Referrer-Policy"] = "strict-origin-when-cross-origin";
  })
  .use(
    cors({
      origin: CORS_ALLOWED_ORIGINS!.split(","),
      // OCI Distribution API requires PUT, PATCH, HEAD, DELETE
      methods: ["GET", "POST", "PUT", "PATCH", "HEAD", "DELETE"],
    }),
  )
  // rate limiting (high limit to support concurrent OCI blob uploads).
  // Keyed on the REAL client IP so it is per-tenant, not one global bucket:
  // behind Cloudflare + the gateway the socket IP is the proxy's.
  .use(
    rateLimit({
      max: 1000,
      duration: 60_000,
      generator: (request, server) => clientRateLimitKey(request, server),
    }),
  )
  // health check endpoint
  .get("/health", async () => {
    const storageStatus = await checkStorageStatus(storage);

    return {
      status: storageStatus === "connected" ? "ok" : "degraded",
      timestamp: Date.now(),
      service: appConfig.name,
      storage: storageStatus,
      commit,
    };
  })
  // readiness endpoint
  .get("/ready", async ({ set }) => {
    try {
      await dbPool.execute(sql`SELECT 1`);

      return {
        status: "ready",
        database: "connected",
        timestamp: Date.now(),
      };
    } catch {
      set.status = 503;

      return {
        status: "not ready",
        database: "disconnected",
        timestamp: Date.now(),
      };
    }
  })
  .use(webhooks)
  // Plugin registry REST endpoints
  .use(pluginsApi)
  // API tokens REST endpoints
  .use(tokensApi)
  // OIDC trusted-publishing token exchange
  .use(oidcApi)
  // Registry token broker (platform identities mint scoped tokens)
  .use(brokerApi)
  // Federation admin routes
  .use(federationRouter)
  // Web content routes (/@namespace/repo/reference)
  .use(webRouter)
  // Cargo registry API
  .use(cargoRouter)
  // npm registry API
  .use(npmRouter)
  // PyPI registry API
  .use(pypiRouter)
  // Schema registry API (OpenAPI / GraphQL / JSON Schema)
  .use(schemasRouter)
  // WASM registry API
  .use(wasmRouter)
  // MCP Registry read API (/mcp/:namespace/v0.1/servers)
  .use(mcpRegistryRouter)
  // Outbound webhook management API
  .use(webhooksRouter)
  // OCI Distribution API v2
  .use(ociRouter)
  .use(
    yoga({
      schema,
      context: createGraphqlContext,
      graphiql: isDevEnv,
      // Yoga logs the original of every error it masks, and a failed query's
      // carries its parameters, so errors are logged safely
      logging: safeYogaLogger,
      plugins: [
        ...armorPlugin,
        createAuthenticationPlugin(),
        createScopeEnforcementPlugin(),
        createMutationScopePlugin(),
        createBillingPlugin(),
        createAuditLogPlugin(),
        // disable GraphQL schema introspection in production to mitigate reverse engineering
        isProdEnv && useDisableIntrospection(),
        // Record operation names and timing only: variables, results, the
        // document, and resolver args carry secrets and personal data. The global
        // provider is passed so spans never fall back to the plugin's console
        // exporter, which prints them into the logs
        useOpenTelemetry(
          {
            variables: false,
            result: false,
            document: false,
            resolvers: false,
          },
          trace.getTracerProvider(),
        ),
        // parser and validation caches recommended for Grafast (https://grafast.org/grafast/servers#envelop)
        useParserCache(),
        useValidationCache(),
        useGrafast(),
      ],
    }),
  )
  .listen(PORT);

// biome-ignore lint/suspicious/noConsole: root logging
console.log(
  `🦊 ${appConfig.name} Elysia server running at ${app.server?.url.toString().slice(0, -1)}`,
);

// biome-ignore lint/suspicious/noConsole: root logging
console.log(
  `📦 ${appConfig.name} OCI Distribution API running at ${app.server?.url}v2/`,
);

// biome-ignore lint/suspicious/noConsole: root logging
console.log(
  `🧘 ${appConfig.name} GraphQL Yoga API running at ${app.server?.url}graphql`,
);

// biome-ignore lint/suspicious/noConsole: root logging
console.log(
  `📦 ${appConfig.name} Cargo registry running at ${app.server?.url}cargo/`,
);

// biome-ignore lint/suspicious/noConsole: root logging
console.log(
  `📦 ${appConfig.name} npm registry running at ${app.server?.url}npm/`,
);

// biome-ignore lint/suspicious/noConsole: root logging
console.log(
  `📦 ${appConfig.name} PyPI registry running at ${app.server?.url}pypi/`,
);

if (await flags.isEnabled("manifold-api-maintenance-mode")) {
  // biome-ignore lint/suspicious/noConsole: root logging
  console.log(
    `🔒 Maintenance mode active — OCI access restricted to: ${maintenanceAllowedNamespaces.join(", ")}`,
  );
}

/**
 * Graceful shutdown handler.
 */
const shutdown = async (signal: string) => {
  // biome-ignore lint/suspicious/noConsole: shutdown logging
  console.log(`[Server] Received ${signal}, shutting down gracefully...`);

  // Stop background timers
  clearInterval(cleanupTimer);
  clearInterval(gcTimer);
  clearInterval(retentionTimer);
  clearInterval(scanTimer);
  clearInterval(tokenPruneTimer);
  if (federationSyncTimer) clearInterval(federationSyncTimer);

  // Stop accepting new connections
  app.stop();

  // Close database pool
  await pgPool.end();

  // biome-ignore lint/suspicious/noConsole: shutdown logging
  console.log("[Server] Shutdown complete");
  process.exit(0);
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
