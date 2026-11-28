/**
 * @file Tokens the platform mints for itself, for registry pulls and pushes.
 *
 * The registry token broker (`broker:<subject>`, see `lib/broker`) hands them
 * to Fractal builds and tenant namespaces, and the scan worker
 * (`system:scanner`) to Trivy. They live in namespaces owned by the platform
 * organization, so honoring one anywhere an API token acts for its
 * namespace's whole organization (the GraphQL API) would hand a tenant build
 * the platform organization. They are for the registry routes only.
 */

/** `createdBy` prefixes of platform-minted tokens */
export const PLATFORM_TOKEN_CREATOR_PREFIXES: readonly string[] = [
  "broker:",
  "system:scanner",
];

/** Whether a token row with this `createdBy` was minted by the platform */
export const isPlatformToken = (createdBy: string): boolean =>
  PLATFORM_TOKEN_CREATOR_PREFIXES.some((prefix) =>
    createdBy.startsWith(prefix),
  );
