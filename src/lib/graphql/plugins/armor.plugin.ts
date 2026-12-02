import { EnvelopArmor } from "@escape.tech/graphql-armor";
import { createQueryLimitsPlugin } from "@omnidotdev/providers/graphql";

import { GRAPHQL_MAX_COMPLEXITY_COST, isProdEnv } from "lib/config/env.config";

/**
 * Cost limit used when GRAPHQL_MAX_COMPLEXITY_COST is unset or malformed, so
 * the limit fails closed instead of letting every query through. Lists are
 * priced at the rows they read (`first`/`last`, or the default page size of 100
 * when left out). This sits 25% over the costliest operation manifold-api's
 * clients send at full pages (RepositoryTags, ~16,094). Three nested lists of
 * 100 are refused
 */
export const DEFAULT_MAX_COST = 21_000;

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
export const createArmorPlugins = (rawMaxCost: string | undefined) => [
  ...new EnvelopArmor({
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
    // priced by the query limits plugin below instead, which reads `first`
    // from the variables; armor's own cost limit counts a variable or omitted
    // `first` as one row
    costLimit: {
      enabled: false,
    },
  }).protect().plugins,
  createQueryLimitsPlugin({
    maxCost: resolveMaxCost(rawMaxCost),
    objectCost: 2,
    scalarCost: 1,
    depthCostFactor: 1.5,
  }),
];

const armorPlugin = createArmorPlugins(GRAPHQL_MAX_COMPLEXITY_COST);

export default armorPlugin;
