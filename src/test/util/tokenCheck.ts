import { createAuthQueryClient } from "@omnidotdev/providers/auth";

import { createGatekeeperTokenCheck } from "lib/auth/gatekeeperToken";

/**
 * The API's Gatekeeper token check as it is built from env, in the given mode,
 * with a fresh userinfo cache and a logger that records the warnings for
 * tokens accepted only because of `log` mode
 * @param mode - `log` or `enforce`
 * @param opaqueTokens - `refuse` (GraphQL) or `policy` (the token routes)
 */
export const makeTokenCheck = (
  mode: "log" | "enforce",
  opaqueTokens: "refuse" | "policy" = "refuse",
) => {
  const warnings: string[] = [];
  const verifyToken = createGatekeeperTokenCheck({
    mode,
    opaqueTokens,
    queryClient: createAuthQueryClient(),
    logger: {
      info: () => {},
      // Keep the per-token policy warnings, not the creation notice
      warn: (message) => {
        if (message.includes("(log mode, accepted)")) warnings.push(message);
      },
    },
  });

  return { verifyToken, warnings };
};

/** Audiences of other Omni APIs and of an MCP server, never this API's */
export const FOREIGN_AUDIENCES = [
  "https://api.keystone.omni.dev",
  "https://mcp.runa.omni.dev/",
] as const;
