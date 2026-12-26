import { clientIpKey } from "@omnidotdev/providers";
import { rateLimit } from "elysia-rate-limit";

/** The bit of Bun's `Server` we use to read the socket address. */
type IpResolvable = {
  requestIP: (request: Request) => { address?: string } | null;
} | null;

/**
 * Trusted proxies in front of this API that write `X-Forwarded-For`: one, the
 * Fractal edge. api.manifold.omni.dev resolves straight to the edge (DNS only,
 * not proxied by Cloudflare), which derives the client address itself and
 * replaces the header with it, so the right-most entry is the client
 */
const TRUSTED_PROXY_HOPS = 1;

/**
 * Resolve the rate-limit key for the real client.
 *
 * Behind the edge the socket IP the app sees is the proxy's, so a naive
 * per-IP limiter collapses to a single global bucket. The key is the client
 * address the edge wrote to `X-Forwarded-For` (`TRUSTED_PROXY_HOPS` from the
 * right), then the direct connection, then `"unknown"` (all such callers share
 * one bucket, the conservative direction). Other client IP headers such as
 * `CF-Connecting-IP` are not read. An IPv6 client counts as its /64, so
 * rotating addresses within one network does not reset its limit
 */
export const clientRateLimitKey = (
  request: Request,
  server: IpResolvable,
): string =>
  clientIpKey({
    headers: request.headers,
    socketIp: server?.requestIP(request)?.address,
    trustedProxyHops: TRUSTED_PROXY_HOPS,
  });

/**
 * The global rate limiter, keyed on the real client (`clientRateLimitKey`).
 * The limit is high to support concurrent OCI blob uploads
 */
export const globalRateLimit = () =>
  rateLimit({
    max: 1000,
    duration: 60_000,
    generator: (request, server) => clientRateLimitKey(request, server),
  });
