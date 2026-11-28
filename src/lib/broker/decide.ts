/**
 * @file What the registry token broker may mint, decided without I/O.
 *
 * A pull token reads one whole namespace; a push token writes exactly one
 * repository in it. Nothing the broker mints is ever `admin`, and a namespace
 * outside the broker's prefix is out of its reach.
 */

import {
  DEFAULT_READ_TTL_SECONDS,
  DEFAULT_WRITE_TTL_SECONDS,
  MIN_TTL_SECONDS,
} from "./config";

import type { RegistryTokenBroker } from "./config";

/** A mint request, as the broker received it */
interface BrokerTokenRequest {
  namespace: string;
  scope: string;
  repository?: string;
  ttlSeconds?: number;
  name?: string;
}

/** A validated mint the database layer carries out */
export interface BrokerTokenPlan {
  namespace: string;
  scope: "read" | "write";
  /** The one repository a push token writes, null for a pull token */
  repository: string | null;
  ttlSeconds: number;
  name: string;
}

/** Why a request was refused */
interface BrokerRefusal {
  status: 400 | 403;
  error: string;
}

/** A namespace name: a lowercase DNS label */
const NAMESPACE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** One OCI repository path component */
const PATH_COMPONENT = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";

/** An OCI repository name inside a namespace, per the distribution spec */
const REPOSITORY = new RegExp(`^${PATH_COMPONENT}(?:/${PATH_COMPONENT})*$`);

/** Longest repository name accepted (the spec's practical limit) */
const MAX_REPOSITORY_LENGTH = 255;

/** Longest token label accepted */
const MAX_NAME_LENGTH = 200;

const clampTtl = (
  requested: number | undefined,
  fallback: number,
  max: number,
) => Math.min(Math.max(requested ?? fallback, MIN_TTL_SECONDS), max);

/**
 * Validate a mint request against what `broker` may do.
 *
 * The namespace must be a DNS label that starts with the broker's prefix and
 * has a name of its own after it. `read` covers the namespace and takes no
 * repository; `write` must name one. A lifetime outside the bounds is clamped
 * into them (the response says when the token expires), never refused
 */
export const planBrokeredToken = (
  broker: RegistryTokenBroker,
  request: BrokerTokenRequest,
): BrokerTokenPlan | BrokerRefusal => {
  const { namespace, scope, repository } = request;

  if (!NAMESPACE.test(namespace)) {
    return { status: 400, error: "Invalid namespace name" };
  }
  if (
    !namespace.startsWith(broker.namespacePrefix) ||
    namespace.length === broker.namespacePrefix.length
  ) {
    return {
      status: 403,
      error: "Namespace is outside this broker's prefix",
    };
  }

  if (
    request.ttlSeconds !== undefined &&
    !Number.isInteger(request.ttlSeconds)
  ) {
    return { status: 400, error: "ttlSeconds must be a whole number" };
  }
  if (request.name !== undefined && request.name.length > MAX_NAME_LENGTH) {
    return { status: 400, error: "Token name is too long" };
  }

  if (scope === "read") {
    if (repository !== undefined) {
      return {
        status: 400,
        error: "A read token covers its namespace and takes no repository",
      };
    }
    return {
      namespace,
      scope,
      repository: null,
      ttlSeconds: clampTtl(
        request.ttlSeconds,
        DEFAULT_READ_TTL_SECONDS,
        broker.maxReadTtlSeconds,
      ),
      name: request.name ?? `broker:read:${namespace}`,
    };
  }

  if (scope === "write") {
    if (
      repository === undefined ||
      repository.length > MAX_REPOSITORY_LENGTH ||
      !REPOSITORY.test(repository)
    ) {
      return {
        status: 400,
        error: "A write token must name one valid repository",
      };
    }
    return {
      namespace,
      scope,
      repository,
      ttlSeconds: clampTtl(
        request.ttlSeconds,
        DEFAULT_WRITE_TTL_SECONDS,
        broker.maxWriteTtlSeconds,
      ),
      name: request.name ?? `broker:write:${namespace}/${repository}`,
    };
  }

  return { status: 400, error: "Scope must be read or write" };
};

/** Whether a plan result is a refusal */
export const isRefusal = (
  result: BrokerTokenPlan | BrokerRefusal,
): result is BrokerRefusal => "status" in result;
