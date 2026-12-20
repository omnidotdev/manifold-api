/**
 * Org scope plugin.
 *
 * Application-layer multi-tenancy for the dashboard GraphQL API: every read of
 * a tenant table is filtered to what the caller may see. A repository is
 * visible when it is public or belongs (through its namespace) to one of the
 * caller's Gatekeeper organizations; a namespace is visible when the caller is
 * a member or it owns a public repository; artifacts, tags and per-artifact
 * metadata inherit their repository's visibility. An empty org set (anonymous,
 * or a caller with no org) matches `ANY('{}')` = false, so only public
 * resources are returned.
 *
 * Each rule is a resource `selectAuth`: a condition grafast attaches to EVERY
 * select of that table, whichever path reaches it. Root fields, nested
 * relation fields (`namespace { repositories }`, `repository { artifacts }`)
 * and mutation payloads are all scoped, so a namespace that is visible for its
 * one public repository does not list its private ones. Filtering through a
 * relation (`filter: { repositories: ... }`) runs its own subquery that
 * `selectAuth` never sees, so relation filters are turned off
 * (`NoRelationFiltersPlugin`).
 *
 * An API token sees private rows only inside the namespace (and optionally the
 * repository) it is bound to, even within a workspace it belongs to.
 *
 * The caller's org ids come from the observer already on the Grafast context
 * (set by the authentication plugin), so there is no separate context field to
 * keep in sync. The Relay `node(id)` accessor and the `*ById` fields are
 * removed from the schema (see the preset's `disablePlugins` and
 * `RemoveQueryNodePlugin`).
 *
 * Registry paths (OCI, npm, Cargo) do NOT go through this schema; they read the
 * same tables directly and enforce their own visibility (public anonymously
 * readable, private requires a token), so this filter is scoped to GraphQL
 * only and does not affect anonymous registry pulls.
 *
 * Every rule applies only when `PROTECT_ROUTES` is on (a tenant-isolated
 * deployment where auth is required). In an ungated single-owner self-host
 * instance there is no org to isolate, so the rules are no-ops and the owner sees everything; a production deployment forces
 * `PROTECT_ROUTES` on via a boot guard, so scoping is always active there.
 *
 * No `EXPORTABLE`: the schema is assembled at boot via `makeSchema`, not
 * pre-compiled, so the rules can be plain closures.
 */

import { TYPES, listOfCodec } from "postgraphile/@dataplan/pg";
import { context, lambda } from "postgraphile/grafast";
import { sql } from "postgraphile/pg-sql2";

import { protectRoutes } from "lib/config/env.config";
import { isTokenObserver } from "lib/graphql/createGraphqlContext";

import type { Step } from "grafast";
import type { ContextObserver } from "lib/graphql/createGraphqlContext";
import type { PgSelectStep } from "postgraphile/@dataplan/pg";
import type { SQL } from "postgraphile/pg-sql2";

/** uuid[] codec for binding the caller's org ids as a SQL placeholder. */
const uuidArrayCodec = listOfCodec(TYPES.uuid);

/**
 * What the caller may see privately: their org ids, and for an API token the
 * namespace (and optionally the repository) it is bound to. A token sees
 * private rows only inside its binding, even in a workspace it belongs to;
 * a signed-in user has no binding (both null)
 */
interface Caller {
  orgIds: SQL;
  namespaceId: SQL;
  repositoryId: SQL;
}

const callerPlaceholders = (select: PgSelectStep): Caller => {
  const $observer = context().get("observer") as Step;
  const binding = (observer: ContextObserver | null) =>
    isTokenObserver(observer) ? observer : null;
  return {
    orgIds: select.placeholder(
      lambda(
        $observer,
        (observer: ContextObserver | null) => observer?.organizations ?? [],
      ) as Step,
      uuidArrayCodec,
    ),
    namespaceId: select.placeholder(
      lambda(
        $observer,
        (observer: ContextObserver | null) =>
          binding(observer)?.namespaceId ?? null,
      ) as Step,
      TYPES.uuid,
    ),
    repositoryId: select.placeholder(
      lambda(
        $observer,
        (observer: ContextObserver | null) =>
          binding(observer)?.repositoryId ?? null,
      ) as Step,
      TYPES.uuid,
    ),
  };
};

/** A read rule, applied to every select of its table */
type SelectAuth = ($select: PgSelectStep) => void;

/**
 * The repository row `repository` (a SQL alias) is visible to the caller: it
 * is public, or its namespace belongs to one of the caller's orgs and, for a
 * token, it lies inside the token's binding
 */
const repositoryVisible = (repository: SQL, caller: Caller): SQL =>
  sql`(${repository}.${sql.identifier("is_public")} or (exists (select 1 from ${sql.identifier("namespace")} as n where n.${sql.identifier("id")} = ${repository}.${sql.identifier("namespace_id")} and n.${sql.identifier("organization_id")} = any (${caller.orgIds})) and (${caller.namespaceId}::uuid is null or ${repository}.${sql.identifier("namespace_id")} = ${caller.namespaceId}) and (${caller.repositoryId}::uuid is null or ${repository}.${sql.identifier("id")} = ${caller.repositoryId})))`;

/**
 * Scope `repository` rows to public rows plus rows whose owning namespace
 * belongs to one of the caller's orgs (for a token, only inside its binding).
 */
const repositoryAuth: SelectAuth = ($select) => {
  if (!protectRoutes) return;

  const caller = callerPlaceholders($select);
  $select.where(() => repositoryVisible($select.alias, caller));
};

/**
 * Scope `namespace` rows to orgs the caller belongs to (for a token, only its
 * own namespace), plus namespaces that own at least one public repository (so
 * a public repo remains browsable through its namespace; the namespace's
 * private repositories stay hidden by the repository rule).
 */
const namespaceAuth: SelectAuth = ($select) => {
  if (!protectRoutes) return;

  const caller = callerPlaceholders($select);
  $select.where(
    () =>
      sql`(${$select.alias}.${sql.identifier("organization_id")} = any (${caller.orgIds}) and (${caller.namespaceId}::uuid is null or ${$select.alias}.${sql.identifier("id")} = ${caller.namespaceId})) or exists (select 1 from ${sql.identifier("repository")} as r where r.${sql.identifier("namespace_id")} = ${$select.alias}.${sql.identifier("id")} and r.${sql.identifier("is_public")})`,
  );
};

/**
 * Scope a child of `repository` (`artifact`, `tag`, `npm_dist_tag` reach
 * `repository` through `repository_id`) to rows whose repository is visible to
 * the caller.
 */
const repositoryChildAuth =
  (foreignKey: string): SelectAuth =>
  ($select) => {
    if (!protectRoutes) return;

    const caller = callerPlaceholders($select);
    $select.where(
      () =>
        sql`exists (select 1 from ${sql.identifier("repository")} as r where r.${sql.identifier("id")} = ${$select.alias}.${sql.identifier(foreignKey)} and ${repositoryVisible(sql.identifier("r"), caller)})`,
    );
  };

/**
 * Scope a child of `artifact` (the per-artifact metadata and scan results key
 * on `artifact_id`) to rows whose artifact's repository is visible to the
 * caller.
 */
const artifactChildAuth =
  (foreignKey: string): SelectAuth =>
  ($select) => {
    if (!protectRoutes) return;

    const caller = callerPlaceholders($select);
    $select.where(
      () =>
        sql`exists (select 1 from ${sql.identifier("artifact")} as a join ${sql.identifier("repository")} as r on r.${sql.identifier("id")} = a.${sql.identifier("repository_id")} where a.${sql.identifier("id")} = ${$select.alias}.${sql.identifier(foreignKey)} and ${repositoryVisible(sql.identifier("r"), caller)})`,
    );
  };

const byRepositoryId = repositoryChildAuth("repository_id");
const byArtifactId = artifactChildAuth("artifact_id");

/**
 * Table name to its read rule. Every table the schema exposes must be here;
 * the rest are removed from GraphQL by `SchemaHardeningPlugin` and
 * `OmitInternalTablesPlugin`
 */
const READ_RULES = {
  namespace: namespaceAuth,
  repository: repositoryAuth,
  artifact: byRepositoryId,
  tag: byRepositoryId,
  npm_dist_tag: byRepositoryId,
  npm_metadata: byArtifactId,
  cargo_metadata: byArtifactId,
  pypi_metadata: byArtifactId,
  scan_result: byArtifactId,
  container_metadata: byArtifactId,
  wasm_metadata: byArtifactId,
  schema_metadata: byArtifactId,
} satisfies Record<string, SelectAuth>;

type ScopedTable = keyof typeof READ_RULES;

const isScopedTable = (name: string): name is ScopedTable =>
  Object.hasOwn(READ_RULES, name);

export const OrgScopePlugin: GraphileConfig.Plugin = {
  name: "OrgScopePlugin",
  version: "1.0.0",
  description: "Scopes every GraphQL read of tenant data to the caller",
  gather: {
    hooks: {
      pgTables_PgResourceOptions(_info, event) {
        const table = event.pgClass.relname;
        if (isScopedTable(table)) {
          event.resourceOptions.selectAuth = READ_RULES[table];
        }
      },
    },
  },
};

/**
 * Every root Query read, by the table it reads. Field names follow
 * PgSimplifyInflection. Each table has a read rule above, which grafast applies
 * to the root read and to every nested read of the same table
 */
const QUERY_FIELD_TABLES: Record<string, ScopedTable> = {
  namespace: "namespace",
  namespaces: "namespace",
  namespaceByName: "namespace",
  repository: "repository",
  repositories: "repository",
  artifact: "artifact",
  artifacts: "artifact",
  tag: "tag",
  tags: "tag",
  npmDistTag: "npm_dist_tag",
  npmDistTags: "npm_dist_tag",
  npmMetadatum: "npm_metadata",
  npmMetadata: "npm_metadata",
  cargoMetadatum: "cargo_metadata",
  cargoMetadata: "cargo_metadata",
  scanResult: "scan_result",
  scanResults: "scan_result",
  containerMetadatum: "container_metadata",
  containerMetadata: "container_metadata",
  wasmMetadatum: "wasm_metadata",
  wasmMetadata: "wasm_metadata",
  schemaMetadatum: "schema_metadata",
  schemaMetadata: "schema_metadata",
  pypiMetadatum: "pypi_metadata",
  pypiMetadata: "pypi_metadata",
};

/**
 * Every Query field that reads an org-scoped table. The reviewed-surface test
 * asserts each table read in the schema is in this set, so a new table cannot
 * ship without a read rule
 */
export const ORG_SCOPED_QUERY_FIELDS: ReadonlySet<string> = new Set(
  Object.keys(QUERY_FIELD_TABLES),
);

/**
 * Turn off filtering by relations (`filter: { repositories: { ... } }`). A
 * relation filter runs its own subquery that the read rules above never see,
 * so from a row in the caller's scope it could test rows outside it. This
 * release of the connection filter plugin ignores its
 * `connectionFilterRelations` option, so the behavior is removed here. Filters
 * on a row's own columns are unaffected
 */
export const NoRelationFiltersPlugin: GraphileConfig.Plugin = {
  name: "NoRelationFiltersPlugin",
  version: "1.0.0",
  schema: {
    entityBehavior: {
      pgCodecRelation: {
        // An override applies after every inferred behavior, including the
        // `filterBy` the connection filter plugin adds to each relation
        override: {
          provides: ["NoRelationFiltersPlugin"],
          callback: (behavior) => [behavior, "-filterBy"],
        },
      },
    },
  },
};
