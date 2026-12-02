import { EnvelopArmor } from "@escape.tech/graphql-armor";

import { GRAPHQL_MAX_COMPLEXITY_COST, isProdEnv } from "lib/config/env.config";

/**
 * Query cost limit used when GRAPHQL_MAX_COMPLEXITY_COST is unset or not a
 * positive number. An unset or malformed value must never disable the limit
 * (`+undefined` is NaN, and no cost exceeds NaN), so the limit fails closed to
 * this. manifold-app's most expensive operation (`Repository`) prices at ~280,
 * and its CI test (src/lib/graphql/queryCost.test.ts there) holds every
 * operation to this limit
 */
export const DEFAULT_MAX_COST = 1000;

/**
 * Resolve the query cost limit from the raw env value, falling back to
 * `DEFAULT_MAX_COST` unless it is a finite positive number
 */
export const resolveMaxCost = (raw: string | undefined): number => {
  const parsed = raw?.trim() ? Number(raw) : Number.NaN;

  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_COST;
};

/**
 * GraphQL Armor security plugins, with the query cost limit resolved from the
 * raw env value
 * @see https://github.com/escape-technologies/graphql-armor
 */
export const createArmorPlugins = (rawMaxCost: string | undefined) =>
  new EnvelopArmor({
    // https://escape.tech/graphql-armor/docs/plugins/block-field-suggestions
    blockFieldSuggestion: {
      enabled: isProdEnv,
    },
    // https://escape.tech/graphql-armor/docs/plugins/max-depth
    maxDepth: {
      enabled: true,
      n: 10,
      // Measure depth through fragment spreads to the fields they select.
      // Unflattened, every spread counts as one extra nesting level, so a query
      // written with fragments (the codegen norm) reads deeper than the identical
      // query inlined, which protects nothing since inlining sidesteps it
      flattenFragments: true,
    },
    // https://escape.tech/graphql-armor/docs/plugins/cost-limit
    costLimit: {
      enabled: true,
      maxCost: resolveMaxCost(rawMaxCost),
      objectCost: 2,
      scalarCost: 1,
      depthCostFactor: 1.5,
      // Price a fragment spread as the fields it selects, at the depth they sit.
      // Unflattened, every spread counts as one extra nesting level, so a
      // selection written with fragments costs 1.5x per spread more than the
      // identical selection inlined, a surcharge that protects nothing since
      // inlining sidesteps it
      flattenFragments: true,
      ignoreIntrospection: true,
    },
  }).protect().plugins;

const armorPlugin = createArmorPlugins(GRAPHQL_MAX_COMPLEXITY_COST);

export default armorPlugin;
