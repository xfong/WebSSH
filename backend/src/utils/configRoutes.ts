import { Express, Request, Response } from 'express';
import os from 'os';
import jwt from 'jsonwebtoken';
import { verifyLoginToken } from './tokens';
import { getNode } from '../session/store';
import { authorizeXpraRequest, XPRA_COOKIE, XpraProxyClaims } from '../xpra/access';
import { JWT_SECRET } from './secrets';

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
   * Returns the URL of the Xpra HTML5 client for a given node.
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

    // Issue a cookie scoped to this one proxy path. It is checked on
    // every request to /xpra-proxy/PORT/... (see xpra/access.ts), because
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
    // sharing: without it each new viewer (another tab, or an admin) would
    // disconnect the previous one.
    // keyboard, keyboard_button: the page around the iframe has a more
    // complete on-screen keyboard than the client's own.
    return res.json({ url: `${proxyPath}?sharing=true&keyboard=false&keyboard_button=false`, port: node.xpraPort });
  });

  /**
   * GET /api/v1/xpra-auth
   * Called by nginx (auth_request) before serving any HTML5 client file under
   * /xpra-proxy/PORT/. (WebSocket upgrades are checked in xpra/proxy.ts.) nginx passes the original URI in X-Original-URI and forwards the
   * browser's cookies. Returns 204 if the cookie authorises that port, else
   * 401/403. Response bodies are ignored by nginx.
   */
  app.get('/api/v1/xpra-auth', async (req: Request, res: Response) => {
    const access = await authorizeXpraRequest(req.header('X-Original-URI'), req.headers.cookie);
    return res.sendStatus(access.ok ? 204 : access.status);
  });
}
