import { Elysia, t } from "elysia";

import { authenticateBroker } from "lib/broker/authenticate";
import { isRefusal, planBrokeredToken } from "lib/broker/decide";
import { mintBrokeredToken, revokeBrokeredToken } from "lib/broker/mint";
import {
  publicRegistryHost,
  registryTokenBrokers,
} from "lib/config/env.config";
import { dbPool } from "lib/db";
import { isPublicRegistryHost } from "lib/oci/auth";

import type { VerifyToken } from "lib/broker/authenticate";
import type { RegistryTokenBroker } from "lib/broker/config";

/** Extract a bearer token from an Authorization header */
const extractBearerToken = (authHeader: string | null): string | null => {
  if (!authHeader?.startsWith("Bearer ")) return null;
  return authHeader.slice(7).trim() || null;
};

interface BrokerApiOptions {
  brokers?: readonly RegistryTokenBroker[];
  db?: typeof dbPool;
  verify?: VerifyToken;
  publicHost?: string | null;
}

/**
 * Registry token broker endpoints.
 *
 * A platform identity configured in `REGISTRY_TOKEN_BROKERS` (the Fractal
 * operator's service account) presents its OIDC identity token and gets a
 * short-lived `mf_` token for a namespace under its prefix: a pull token that
 * reads the whole namespace, or a push token that writes exactly one
 * repository. The namespace (and a push token's repository) is provisioned on
 * first use for the broker's organization; one that belongs to anyone else is
 * never adopted. Outside its prefix it only gets a read token for exactly one
 * of its `sharedRepositories` (`scope: "read"` with that `namespace` and
 * `repository`), which must already exist in a namespace of its organization.
 * Nothing minted here is `admin`, and the plaintext is returned once and never
 * stored.
 *
 * - `POST /api/broker/tokens` `{ namespace, scope, repository?, ttlSeconds?, name? }`
 * - `DELETE /api/broker/tokens/:id` revokes a token this broker minted
 */
export const createBrokerApi = ({
  brokers = registryTokenBrokers,
  db = dbPool,
  verify,
  publicHost = publicRegistryHost,
}: BrokerApiOptions = {}) => {
  /** The broker a request authenticates as, refusing the public host unless allowed */
  const identify = async (request: Request) => {
    const token = extractBearerToken(request.headers.get("authorization"));
    if (!token) return null;
    const broker = await authenticateBroker(token, brokers, verify);
    if (!broker) return null;
    if (
      !broker.allowPublicHost &&
      isPublicRegistryHost(request.headers.get("host"), publicHost)
    ) {
      return null;
    }
    return broker;
  };

  return new Elysia({ prefix: "/api/broker" })
    .post(
      "/tokens",
      async ({ body, request, set }) => {
        const broker = await identify(request);
        if (!broker) {
          set.status = 401;
          return { error: "Untrusted identity" };
        }

        const plan = planBrokeredToken(broker, body);
        if (isRefusal(plan)) {
          set.status = plan.status;
          return { error: plan.error };
        }

        const result = await mintBrokeredToken(db, broker, plan);
        if (!result.ok) {
          set.status = result.status;
          return result.body ?? { error: result.error };
        }

        return {
          token: result.token,
          plaintextToken: result.plaintextToken,
        };
      },
      {
        body: t.Object({
          namespace: t.String({ minLength: 1, maxLength: 63 }),
          scope: t.String(),
          repository: t.Optional(t.String({ minLength: 1, maxLength: 255 })),
          ttlSeconds: t.Optional(t.Number()),
          name: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
        }),
      },
    )
    .delete(
      "/tokens/:id",
      async ({ params, request, set }) => {
        const broker = await identify(request);
        if (!broker) {
          set.status = 401;
          return { error: "Untrusted identity" };
        }

        if (!(await revokeBrokeredToken(db, broker, params.id))) {
          set.status = 404;
          return { error: "Token not found" };
        }
        return { id: params.id, isActive: false };
      },
      { params: t.Object({ id: t.String({ format: "uuid" }) }) },
    );
};

const brokerApi = createBrokerApi();

export default brokerApi;
