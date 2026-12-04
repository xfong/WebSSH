import { IncomingMessage } from 'http';

/**
 * Extra origins allowed to open Socket.IO connections, as a comma-separated
 * list of full origins (e.g. "https://webssh.example.com:8443"). Normally
 * empty: the page and the sockets are served from the same host.
 */
const EXTRA_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter((o) => o.length > 0),
);

/** Strips an optional :port (handles bracketed IPv6) and lowercases. */
function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0];
}

/**
 * Socket.IO allowRequest check: accept a handshake only if the browser's
 * Origin is this site. Comparison is by hostname, because nginx forwards
 * "Host: $host" without the published port while the browser's Origin keeps
 * it (e.g. https://server:8443). Requests without an Origin header come from
 * non-browser clients, which cannot be driven by a malicious web page, and
 * still need a valid login token.
 */
export function isAllowedOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (EXTRA_ORIGINS.has(origin.replace(/\/+$/, ''))) return true;

  let originHost: string;
  try {
    originHost = new URL(origin).hostname.toLowerCase();
  } catch {
    return false;
  }
  const host = req.headers.host;
  return !!host && hostnameOf(host) === originHost;
}
