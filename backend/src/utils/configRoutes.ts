import { Express, Request, Response } from 'express';
import os from 'os';
import jwt from 'jsonwebtoken';
import { verifyLoginToken, isRevoked } from './tokens';
import { getNode } from '../session/store';
import { getXpraPortForUser, isXpraPort } from '../xpra/manager';
import { JWT_SECRET } from './secrets';

/** Name of the cookie that authorises access to /xpra-proxy/PORT/. */
const XPRA_COOKIE = 'webssh_xpra';

/** Claims carried by the Xpra proxy cookie. */
interface XpraProxyClaims {
  purpose: 'xpra-proxy';
  viewer: string;   // who is viewing (owner or admin)
  owner: string;    // whose Xpra session this is
  port: number;
  loginJti: string; // login token it was issued for; revoked on logout
}

/** Reads one cookie value from a raw Cookie header. */
function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return undefined;
}

export function registerConfigRoutes(app: Express): void {
  /**
   * GET /api/v1/config
   * Returns server-side configuration needed by the frontend before login.
   */
  app.get('/api/v1/config', (_req: Request, res: Response) => {
    res.json({
      hostname: process.env.SERVER_HOSTNAME || os.hostname(),
      themes: ['light', 'dark', 'system'],
    });
  });

  /**
   * GET /api/v1/xpra-url/:nodeId
   * Returns the nginx proxy URL for the Xpra HTML5 server for a given node.
   * The URL is of the form /xpra-proxy/PORT/ and can be used as an iframe src.
   *
   * Requires a valid JWT (Bearer token in Authorization header).
   * Only the node owner or an admin may access this endpoint.
   */
  app.get('/api/v1/xpra-url/:nodeId', async (req: Request, res: Response) => {
    // Verify JWT
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const token = authHeader.slice(7);
    let auth: { username: string; role: string; jti: string; exp: number };
    try {
      auth = await verifyLoginToken(token);
    } catch {
      return res.status(401).json({ error: 'Invalid token' });
    }

    const { nodeId } = req.params;
    const node = await getNode(nodeId);

    if (!node || node.type !== 'xpra') {
      return res.status(404).json({ error: 'Xpra session not found' });
    }

    if (auth.role !== 'admin' && node.username !== auth.username) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (!node.xpraPort) {
      return res.status(503).json({ error: 'No Xpra port assigned to this session' });
    }

    // Issue a cookie scoped to this one proxy path. nginx checks it (via
    // GET /api/v1/xpra-auth) on every request to /xpra-proxy/PORT/..., because
    // the iframe and the Xpra HTML5 client cannot send an Authorization header.
    // The cookie expires together with the user's login token.
    const proxyPath = `/xpra-proxy/${node.xpraPort}/`;
    const nowSec = Math.floor(Date.now() / 1000);
    const loginExp = auth.exp ?? nowSec + 12 * 3600;
    const ttlSec = Math.max(loginExp - nowSec, 1);
    const claims: XpraProxyClaims = {
      purpose: 'xpra-proxy',
      viewer: auth.username,
      owner: node.username,
      port: node.xpraPort,
      loginJti: auth.jti,
    };
    const cookieToken = jwt.sign(claims, JWT_SECRET, { expiresIn: ttlSec });
    res.cookie(XPRA_COOKIE, cookieToken, {
      path: proxyPath,
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      maxAge: ttlSec * 1000,
    });

    // Return the nginx proxy URL — the browser loads this as an iframe src
    return res.json({ url: proxyPath, port: node.xpraPort });
  });

  /**
   * GET /api/v1/xpra-auth
   * Called by nginx (auth_request) before proxying any /xpra-proxy/PORT/...
   * request. nginx passes the original URI in X-Original-URI and forwards the
   * browser's cookies. Returns 204 if the cookie authorises that port, else
   * 401/403. Response bodies are ignored by nginx.
   */
  app.get('/api/v1/xpra-auth', async (req: Request, res: Response) => {
    const originalUri = req.header('X-Original-URI') || '';
    const m = originalUri.match(/^\/xpra-proxy\/(\d{1,5})(?:[/?]|$)/);
    if (!m) return res.sendStatus(403);
    const port = parseInt(m[1], 10);
    if (!isXpraPort(port)) return res.sendStatus(403);

    const token = readCookie(req.headers.cookie, XPRA_COOKIE);
    if (!token) return res.sendStatus(401);

    let claims: XpraProxyClaims;
    try {
      claims = jwt.verify(token, JWT_SECRET) as XpraProxyClaims;
    } catch {
      return res.sendStatus(401);
    }
    if (claims.purpose !== 'xpra-proxy' || claims.port !== port) {
      return res.sendStatus(403);
    }
    // Logging out revokes the login token, and with it this cookie.
    if (!claims.loginJti || await isRevoked(claims.loginJti)) {
      return res.sendStatus(401);
    }

    // The port must still belong to the owner's Xpra session. Ports are
    // reused after a session stops, so an old cookie must not open a newer
    // session that happens to get the same port.
    const currentPort = await getXpraPortForUser(claims.owner);
    if (currentPort !== port) return res.sendStatus(403);

    return res.sendStatus(204);
  });
}
