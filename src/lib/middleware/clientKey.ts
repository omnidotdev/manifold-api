import { clientIpKey } from "@omnidotdev/providers";

/** The bit of Bun's `Server` we use to read the socket address. */
type IpResolvable = {
  requestIP: (request: Request) => { address?: string } | null;
} | null;

/**
 * Trusted proxies in front of this API that append to `X-Forwarded-For`: one,
 * the Fractal ingress. api.manifold.omni.dev resolves straight to the ingress
 * (DNS only, not proxied by Cloudflare), so the right-most entry is the client
 */
const TRUSTED_PROXY_HOPS = 1;

/**
 * Resolve the rate-limit key for the real client.
 *
 * Behind the gateway the socket IP the app sees is the proxy's, so a naive
 * per-IP limiter collapses to a single global bucket. The key is the
 * `X-Forwarded-For` entry the ingress appended (`TRUSTED_PROXY_HOPS` from the
 * right), then the direct connection, then `"unknown"` (all such callers share
 * one bucket, the conservative direction). Entries further left and headers
 * like `CF-Connecting-IP` are client-supplied here, so they are never read. An
 * IPv6 client counts as its /64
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
