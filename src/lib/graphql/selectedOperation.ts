import { GraphQLError, Kind, getOperationAST } from "graphql";

import type {
  DocumentNode,
  FieldNode,
  FragmentDefinitionNode,
  OperationDefinitionNode,
  SelectionSetNode,
} from "graphql";

/** The operation a request runs, with every field selected at its root */
interface SelectedOperation {
  /** The operation execution runs, or null when none can be picked */
  operation: OperationDefinitionNode | null;
  /**
   * Every root field, including those inside inline fragments and fragment
   * spreads. Fields under `@skip`/`@include` are listed too
   */
  fields: FieldNode[];
  /** Whether any root field sits inside a fragment */
  hasFragments: boolean;
}

/**
 * Pick the operation execution will run (by `operationName`, exactly as the
 * executor does) and collect its root fields through any fragments.
 *
 * Request gates check this operation and every field in it
 */
export const selectOperation = (
  document: DocumentNode,
  operationName?: string | null,
): SelectedOperation => {
  const operation = getOperationAST(document, operationName ?? undefined);
  if (!operation) return { operation: null, fields: [], hasFragments: false };

  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(definition.name.value, definition);
    }
  }

  const fields: FieldNode[] = [];
  let hasFragments = false;
  const visited = new Set<string>();

  const collect = (selectionSet: SelectionSetNode) => {
    for (const selection of selectionSet.selections) {
      if (selection.kind === Kind.FIELD) {
        fields.push(selection);
        continue;
      }
      hasFragments = true;
      if (selection.kind === Kind.INLINE_FRAGMENT) {
        collect(selection.selectionSet);
        continue;
      }
      const name = selection.name.value;
      if (visited.has(name)) continue;
      visited.add(name);
      const fragment = fragments.get(name);
      if (fragment) collect(fragment.selectionSet);
    }
  };
  collect(operation.selectionSet);

  return { operation, fields, hasFragments };
};

/**
 * Refusal for a mutation request a gate cannot check field by field: no
 * operation can be picked, or the mutation root holds a fragment
 */
export const uncheckableOperation = () =>
  new GraphQLError(
    "Select each mutation field directly, not through a fragment",
    { extensions: { code: "FORBIDDEN" } },
  );
