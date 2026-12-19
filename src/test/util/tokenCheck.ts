import { createAuthQueryClient } from "@omnidotdev/providers/auth";

import { createGatekeeperTokenCheck } from "lib/auth/gatekeeperToken";

/**
 * The API's Gatekeeper token check as it is built from env, in the given mode,
 * with a fresh userinfo cache and a logger that records the warnings for
 * tokens accepted only because of `log` mode
 * @param mode - `log` or `enforce`
 */
export const makeTokenCheck = (mode: "log" | "enforce") => {
  const warnings: string[] = [];
  const verifyToken = createGatekeeperTokenCheck({
    mode,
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
