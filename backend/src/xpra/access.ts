import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../utils/secrets';
import { isRevoked } from '../utils/tokens';
import { getXpraPortForUser, isXpraPort } from './manager';

/** Name of the cookie that authorises access to /xpra-proxy/PORT/. */
export const XPRA_COOKIE = 'webssh_xpra';

/** Claims carried by the Xpra proxy cookie. */
export interface XpraProxyClaims {
  purpose: 'xpra-proxy';
  viewer: string;   // who is viewing (owner or admin)
  owner: string;    // whose Xpra session this is
  port: number;
  loginJti: string; // login token it was issued for; revoked on logout
}

export type XpraAccess =
  | { ok: true; claims: XpraProxyClaims }
  | { ok: false; status: 401 | 403 };

/** Reads one cookie value from a raw Cookie header. */
function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return undefined;
}

/**
 * Decides whether a request for /xpra-proxy/PORT/... may proceed, from its
 * URI and Cookie header. Used for both the static client files (through
 * nginx auth_request) and the WebSocket stream.
 */
export async function authorizeXpraRequest(
  uri: string | undefined,
  cookieHeader: string | undefined,
): Promise<XpraAccess> {
  const m = (uri || '').match(/^\/xpra-proxy\/(\d{1,5})(?:[/?]|$)/);
  if (!m) return { ok: false, status: 403 };
  const port = parseInt(m[1], 10);
  if (!isXpraPort(port)) return { ok: false, status: 403 };

  const token = readCookie(cookieHeader, XPRA_COOKIE);
  if (!token) return { ok: false, status: 401 };

  let claims: XpraProxyClaims;
  try {
    claims = jwt.verify(token, JWT_SECRET) as XpraProxyClaims;
  } catch {
    return { ok: false, status: 401 };
  }
  if (claims.purpose !== 'xpra-proxy' || claims.port !== port) {
    return { ok: false, status: 403 };
  }
  // Logging out revokes the login token, and with it this cookie.
  if (!claims.loginJti || await isRevoked(claims.loginJti)) {
    return { ok: false, status: 401 };
  }
  // The port must still belong to the owner's Xpra session. Ports are
  // reused after a session stops, so an old cookie must not open a newer
  // session that happens to get the same port.
  if (await getXpraPortForUser(claims.owner) !== port) return { ok: false, status: 403 };

  return { ok: true, claims };
}
