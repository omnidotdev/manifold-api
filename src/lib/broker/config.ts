/**
 * @file Declarative configuration of the registry token broker.
 *
 * A broker is a platform identity (an OIDC subject, such as the Fractal
 * operator's Kubernetes service account) that may provision namespaces under
 * one name prefix and mint short-lived tokens scoped to them, plus read
 * tokens for exactly one of the platform repositories it lists as shared.
 * Entries come from the `REGISTRY_TOKEN_BROKERS` env (set by Pulumi), so the
 * trust is GitOps-managed and reviewable, never a row someone inserted by
 * hand.
 */

import { parseRepositoryPath } from "./names";

/** Shortest lifetime a brokered token may have, in seconds */
export const MIN_TTL_SECONDS = 300;

/** Lifetime of a pull (read) token when the request names none: 30 days */
export const DEFAULT_READ_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Longest lifetime of a pull token, unless the broker sets its own: 90 days */
export const DEFAULT_MAX_READ_TTL_SECONDS = 90 * 24 * 60 * 60;

/** Lifetime of a push (write) token when the request names none: 1 hour */
export const DEFAULT_WRITE_TTL_SECONDS = 60 * 60;

/** Longest lifetime of a push token, unless the broker sets its own: 6 hours */
export const DEFAULT_MAX_WRITE_TTL_SECONDS = 6 * 60 * 60;

/** A platform identity the broker mints registry tokens for */
export interface RegistryTokenBroker {
  /** OIDC issuer URL its identity tokens carry as `iss` */
  issuer: string;
  /** Expected `aud` of its identity tokens */
  audience: string;
  /** Expected `sub`, e.g. `system:serviceaccount:fractal-system:fractal-operator` */
  subject: string;
  /** Explicit JWKS URL; resolved through OIDC discovery when omitted */
  jwksUri: string | null;
  /** Bearer token file authenticating the JWKS fetch (a Kubernetes apiserver) */
  jwksAuthTokenPath: string | null;
  /**
   * Prefix of every namespace it may provision and mint for, ending in `-`
   * (e.g. `fractal-`). It can never reach a namespace outside it
   */
  namespacePrefix: string;
  /** Organization that owns the namespaces it provisions */
  organizationId: string;
  /** Longest pull token lifetime it may ask for, in seconds */
  maxReadTtlSeconds: number;
  /** Longest push token lifetime it may ask for, in seconds */
  maxWriteTtlSeconds: number;
  /**
   * Whether it may call the broker API through the public host
   * (`PUBLIC_URL`). Off by default: a platform identity reaches the API over
   * the private network. Its tokens are never honored over the public host
   * either way (see `honoredToken` in lib/oci/auth)
   */
  allowPublicHost: boolean;
  /**
   * Platform repositories outside its prefix it may mint read tokens for, as
   * `<namespace>/<repository>` paths (e.g. `omni/heartbeat-api`), sorted.
   * Each such token reads exactly one of them: never a write, never another
   * repository, and never one in a namespace another organization owns. For
   * private platform images its workloads run in the namespaces it
   * provisions, without making them public
   */
  sharedRepositories: readonly string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A prefix of a lowercase DNS label, ending in `-` (e.g. `fractal-`) */
const NAMESPACE_PREFIX = /^[a-z0-9][a-z0-9-]*-$/;

const nonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/**
 * Parse entry `index`'s `sharedRepositories`: `<namespace>/<repository>`
 * paths, none of them in a namespace under the broker's own prefix (those are
 * tenants' namespaces, never shared). A path that is not well-formed is
 * dropped with a warning, and a value that is not a list shares nothing: only
 * ever less is shared, and the broker's pull and push tokens keep working
 */
const parseSharedRepositories = (
  value: unknown,
  namespacePrefix: string,
  index: number,
): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    console.warn(
      `REGISTRY_TOKEN_BROKERS entry ${index} sharedRepositories is not a list, nothing shared`,
    );
    return [];
  }
  const paths = new Set<string>();
  value.forEach((item, position) => {
    const path = typeof item === "string" ? parseRepositoryPath(item) : null;
    if (!path || path.namespace.startsWith(namespacePrefix)) {
      console.warn(
        `REGISTRY_TOKEN_BROKERS entry ${index} sharedRepositories item ${position} is invalid, ignored`,
      );
      return;
    }
    paths.add(`${path.namespace}/${path.repository}`);
  });
  return [...paths].sort();
};

const positiveSeconds = (value: unknown, fallback: number): number | null => {
  if (value === undefined) return fallback;
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_TTL_SECONDS
    ? value
    : null;
};

/**
 * Validate configured entry `index`. Returns null for an entry that is not
 * well-formed, so one bad entry never widens or breaks the others
 */
const parseEntry = (
  raw: unknown,
  index: number,
): RegistryTokenBroker | null => {
  if (!raw || typeof raw !== "object") return null;
  const entry = raw as Record<string, unknown>;

  if (
    !nonEmptyString(entry.issuer) ||
    !nonEmptyString(entry.audience) ||
    !nonEmptyString(entry.subject) ||
    typeof entry.namespacePrefix !== "string" ||
    !NAMESPACE_PREFIX.test(entry.namespacePrefix) ||
    typeof entry.organizationId !== "string" ||
    !UUID.test(entry.organizationId)
  ) {
    return null;
  }
  if (entry.jwksUri !== undefined && !nonEmptyString(entry.jwksUri)) {
    return null;
  }
  if (
    entry.jwksAuthTokenPath !== undefined &&
    !nonEmptyString(entry.jwksAuthTokenPath)
  ) {
    return null;
  }
  if (
    entry.allowPublicHost !== undefined &&
    typeof entry.allowPublicHost !== "boolean"
  ) {
    return null;
  }

  const maxReadTtlSeconds = positiveSeconds(
    entry.maxReadTtlSeconds,
    DEFAULT_MAX_READ_TTL_SECONDS,
  );
  const maxWriteTtlSeconds = positiveSeconds(
    entry.maxWriteTtlSeconds,
    DEFAULT_MAX_WRITE_TTL_SECONDS,
  );
  if (maxReadTtlSeconds === null || maxWriteTtlSeconds === null) return null;

  const sharedRepositories = parseSharedRepositories(
    entry.sharedRepositories,
    entry.namespacePrefix,
    index,
  );

  return {
    issuer: entry.issuer,
    audience: entry.audience,
    subject: entry.subject,
    jwksUri: (entry.jwksUri as string | undefined) ?? null,
    jwksAuthTokenPath: (entry.jwksAuthTokenPath as string | undefined) ?? null,
    namespacePrefix: entry.namespacePrefix,
    organizationId: entry.organizationId.toLowerCase(),
    maxReadTtlSeconds,
    maxWriteTtlSeconds,
    allowPublicHost: (entry.allowPublicHost as boolean | undefined) ?? false,
    sharedRepositories,
  };
};

/**
 * Parse `REGISTRY_TOKEN_BROKERS` (a JSON array). A malformed document or entry
 * is dropped with a warning, never thrown: the broker is optional, so bad
 * config disables it rather than stopping the API from booting
 */
export const parseRegistryTokenBrokers = (
  raw: string,
): RegistryTokenBroker[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn("REGISTRY_TOKEN_BROKERS is not valid JSON, broker disabled");
    return [];
  }
  if (!Array.isArray(parsed)) {
    console.warn("REGISTRY_TOKEN_BROKERS is not a JSON array, broker disabled");
    return [];
  }

  const brokers: RegistryTokenBroker[] = [];
  parsed.forEach((raw, index) => {
    const broker = parseEntry(raw, index);
    if (broker) {
      brokers.push(broker);
    } else {
      console.warn(`REGISTRY_TOKEN_BROKERS entry ${index} is invalid, ignored`);
    }
  });
  return brokers;
};
