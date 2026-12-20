import { eq } from "drizzle-orm";
import { GraphQLError, getArgumentValues } from "graphql";

import { checkTokenPermission } from "lib/auth/checkTokenPermission";
import {
  artifactTable,
  namespaceTable,
  repositoryTable,
  tagTable,
} from "lib/db/schema";
import { isTokenObserver } from "lib/graphql/createGraphqlContext";
import {
  selectOperation,
  uncheckableOperation,
} from "lib/graphql/selectedOperation";

import type { Plugin } from "graphql-yoga";
import type {
  ContextObserver,
  GraphQLContext,
} from "lib/graphql/createGraphqlContext";

type Db = GraphQLContext["db"];

/**
 * Mutation names that require admin scope.
 * These are destructive operations that cannot be undone.
 */
const DELETE_MUTATIONS = new Set([
  "deleteNamespace",
  "deleteNamespaceById",
  "deleteNamespaceByName",
  "deleteRepository",
  "deleteRepositoryById",
  "deleteArtifact",
  "deleteArtifactById",
]);

/** A namespace, and optionally one repository of it, that a write lands in */
interface Target {
  namespaceId: string;
  repositoryId: string | null;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

const asId = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const namespaceTarget = async (
  db: Db,
  where: { id?: unknown; name?: unknown },
): Promise<Target | null> => {
  const id = asId(where.id);
  const name = asId(where.name);
  if (!id && !name) return null;
  const [row] = await db
    .select({ id: namespaceTable.id })
    .from(namespaceTable)
    .where(
      id ? eq(namespaceTable.id, id) : eq(namespaceTable.name, name as string),
    )
    .limit(1);
  return row ? { namespaceId: row.id, repositoryId: null } : null;
};

const repositoryTarget = async (
  db: Db,
  repositoryId: unknown,
): Promise<Target | null> => {
  const id = asId(repositoryId);
  if (!id) return null;
  const [row] = await db
    .select({ namespaceId: repositoryTable.namespaceId })
    .from(repositoryTable)
    .where(eq(repositoryTable.id, id))
    .limit(1);
  return row ? { namespaceId: row.namespaceId, repositoryId: id } : null;
};

const artifactTarget = async (
  db: Db,
  artifactId: unknown,
): Promise<Target | null> => {
  const id = asId(artifactId);
  if (!id) return null;
  const [row] = await db
    .select({ repositoryId: artifactTable.repositoryId })
    .from(artifactTable)
    .where(eq(artifactTable.id, id))
    .limit(1);
  return row ? repositoryTarget(db, row.repositoryId) : null;
};

const tagTarget = async (db: Db, tagId: unknown): Promise<Target | null> => {
  const id = asId(tagId);
  if (!id) return null;
  const [row] = await db
    .select({ repositoryId: tagTable.repositoryId })
    .from(tagTable)
    .where(eq(tagTable.id, id))
    .limit(1);
  return row ? repositoryTarget(db, row.repositoryId) : null;
};

/**
 * Every namespace and repository a mutation writes to, resolved from the rows
 * it names: the row it changes, the parent a create names, and the parent a
 * patch moves the row to. Null when a target cannot be resolved, which a
 * token is refused for
 */
const TARGETS: Record<
  string,
  (db: Db, input: Record<string, unknown>) => Promise<(Target | null)[]>
> = {
  // a token acts inside one existing namespace, so it never creates one
  createNamespace: async () => [null],
  updateNamespace: async (db, input) => [
    await namespaceTarget(db, { id: input.rowId }),
  ],
  updateNamespaceByName: async (db, input) => [
    await namespaceTarget(db, { name: input.name }),
  ],
  deleteNamespace: async (db, input) => [
    await namespaceTarget(db, { id: input.rowId }),
  ],
  deleteNamespaceByName: async (db, input) => [
    await namespaceTarget(db, { name: input.name }),
  ],
  createRepository: async (db, input) => [
    await namespaceTarget(db, { id: asRecord(input.repository).namespaceId }),
  ],
  updateRepository: async (db, input) => {
    const patch = asRecord(input.patch);
    const targets = [await repositoryTarget(db, input.rowId)];
    if (patch.namespaceId !== undefined) {
      targets.push(await namespaceTarget(db, { id: patch.namespaceId }));
    }
    return targets;
  },
  deleteRepository: async (db, input) => [
    await repositoryTarget(db, input.rowId),
  ],
  createArtifact: async (db, input) => [
    await repositoryTarget(db, asRecord(input.artifact).repositoryId),
  ],
  deleteArtifact: async (db, input) => [await artifactTarget(db, input.rowId)],
  createTag: async (db, input) => [
    await repositoryTarget(db, asRecord(input.tag).repositoryId),
  ],
  updateTag: async (db, input) => {
    const patch = asRecord(input.patch);
    const targets = [await tagTarget(db, input.rowId)];
    if (patch.repositoryId !== undefined) {
      targets.push(await repositoryTarget(db, patch.repositoryId));
    }
    return targets;
  },
  deleteTag: async (db, input) => [await tagTarget(db, input.rowId)],
};

const forbidden = (requiredScope: string, tokenScope: string) =>
  new GraphQLError(
    `API token lacks required '${requiredScope}' scope for this operation`,
    {
      extensions: { code: "FORBIDDEN", requiredScope, tokenScope },
    },
  );

/**
 * Create scope enforcement plugin for API token authorization.
 *
 * Intercepts GraphQL execution and enforces permission scopes for API tokens.
 * JWT users pass through without scope checks (they use org-level RBAC).
 *
 * Scope hierarchy: read < write < admin
 * - Queries require `read`
 * - Mutations require `write`
 * - Delete mutations require `admin`
 *
 * A token is bound to one namespace (and optionally one repository of it).
 * Every mutation is checked against the namespace and repository it actually
 * writes to, and a mutation whose target cannot be resolved is refused. Reads
 * are narrowed to the binding by the org-scope read rules
 */
const createScopeEnforcementPlugin = (): Plugin => ({
  async onExecute({ args, setResultAndStopExecution }) {
    const { observer, db } = args.contextValue as unknown as {
      observer?: ContextObserver | null;
      db: Db;
    };

    // JWT users pass through without scope checks
    if (!isTokenObserver(observer ?? null)) return;
    const token = observer as Extract<ContextObserver, { isApiToken: true }>;

    const { operation, fields, hasFragments } = selectOperation(
      args.document,
      args.operationName,
    );
    if (!operation) {
      setResultAndStopExecution({ errors: [uncheckableOperation()] });
      return;
    }

    const binding = {
      scope: token.scope,
      namespaceId: token.namespaceId,
      repositoryId: token.repositoryId,
    };

    if (operation.operation !== "mutation") {
      if (
        !checkTokenPermission(
          binding,
          token.namespaceId,
          token.repositoryId,
          "read",
        )
      ) {
        setResultAndStopExecution({ errors: [forbidden("read", token.scope)] });
      }
      return;
    }

    // each root field is checked against its own target, so each must be
    // selected directly
    if (hasFragments) {
      setResultAndStopExecution({ errors: [uncheckableOperation()] });
      return;
    }

    const mutationFields = args.schema.getMutationType()?.getFields() ?? {};

    for (const selection of fields) {
      const name = selection.name.value;
      const required = DELETE_MUTATIONS.has(name) ? "admin" : "write";
      const resolveTargets = TARGETS[name];
      const fieldDef = mutationFields[name];

      let targets: (Target | null)[] = [null];
      if (resolveTargets && fieldDef) {
        let input: Record<string, unknown> = {};
        try {
          input = asRecord(
            getArgumentValues(
              fieldDef,
              selection,
              args.variableValues as Record<string, unknown> | undefined,
            ).input,
          );
        } catch {
          // invalid arguments: no target resolves, so the token is refused
        }
        targets = await resolveTargets(db, input);
      }

      const allowed = targets.every(
        (target) =>
          target !== null &&
          checkTokenPermission(
            binding,
            target.namespaceId,
            target.repositoryId,
            required,
          ),
      );
      if (!allowed) {
        setResultAndStopExecution({
          errors: [forbidden(required, token.scope)],
        });
        return;
      }
    }
  },
});

export default createScopeEnforcementPlugin;
