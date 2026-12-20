import { selectOperation } from "lib/graphql/selectedOperation";
import logAuditEvent from "lib/logging/logAuditEvent";

import type { Plugin } from "graphql-yoga";
import type { ContextObserver } from "lib/graphql/createGraphqlContext";

/**
 * Log GraphQL mutations as audit events
 */
const createAuditLogPlugin = (): Plugin => ({
  onExecute({ args }) {
    const observer = (args.contextValue as { observer?: ContextObserver })
      .observer;
    const { operation, fields } = selectOperation(
      args.document,
      args.operationName,
    );
    if (!operation || operation.operation !== "mutation") return;

    // every root field of the operation that runs, fragments included
    const mutationNames = fields.map((field) => field.name.value);

    for (const name of mutationNames) {
      logAuditEvent(
        { userId: observer?.id },
        {
          action: `graphql.${name}`,
          resource: "graphql",
          resourceId: name,
        },
      );
    }
  },
});

export default createAuditLogPlugin;
