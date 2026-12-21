import { Express, Request, Response } from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { authenticateViaPam } from './pam';
import { authenticateUser as authenticateViaLdap } from './ldap';
import { authenticateAdmin } from './admin';
import { beginLoginAttempt, clientAddress, formatWait } from './rateLimit';
import { closeXpraStreams } from '../xpra/proxy';
import { signLoginToken, verifyLoginToken, revokeToken } from '../utils/tokens';

/** Socket.IO namespaces whose sockets are closed when their token is revoked. */
const AUTHENTICATED_NAMESPACES = ['/ws/control', '/ws/terminal'];

/**
 * Returns true if at least one LDAP server is configured.
 * Evaluated lazily so that changes to the environment variable are picked up
 * without restarting the process (though in practice the container must be
 * restarted to pick up .env changes).
 */
function ldapConfigured(): boolean {
  return (process.env.LDAP_HOST || '')
    .split(',')
    .map(h => h.trim().replace(/^ldaps?:\/\//i, ''))
    .filter(h => h.length > 0)
    .length > 0;
}

type CredentialCheck =
  | { result: 'ok'; role: 'user' | 'admin' }
  | { result: 'denied' }
  | { result: 'unavailable'; error: string; timedOut?: boolean };

/**
 * Checks a username and password.
 *
 * Authentication order:
 *   1. Admin check (local bcrypt hash — always checked first, no PAM/LDAP)
 *   2. PAM helper (host PAM stack via Unix socket → SSSD → LDAP/local accounts)
 *   3. Direct LDAP fallback — ONLY if PAM is unavailable AND LDAP_HOST is set.
 *
 * Returns 'unavailable' if nothing was able to check the password.
 */
async function checkCredentials(username: string, password: string): Promise<CredentialCheck> {
  // ── Step 1: Admin check (local account, independent of PAM/LDAP) ──────────
  // If the username matches the configured admin username, the result of the
  // local bcrypt check is FINAL — do not fall through to PAM or LDAP.
  const ADMIN_USERNAME = process.env.ADMIN_USERNAME!;
  if (username === ADMIN_USERNAME) {
    const isAdmin = await authenticateAdmin(username, password);
    if (isAdmin) {
      return { result: 'ok', role: 'admin' };
    }
    // Username is the admin account but password is wrong — reject immediately.
    return { result: 'denied' };
  }

  // ── Step 2: PAM authentication (primary path for regular users) ───────────
  const pamResult = await authenticateViaPam(username, password);

  if (pamResult.ok) {
    // PAM authenticated the user successfully.
    return { result: 'ok', role: 'user' };
  }

  if (!pamResult.unavailable) {
    // PAM helper is running but returned a definitive auth failure.
    // Do not fall through to LDAP — the credentials are wrong.
    // Log anything other than a plain rejection (locked account, PAM
    // misconfiguration, ...), which the user cannot tell from the response.
    if (pamResult.error && pamResult.error !== 'Authentication failed') {
      console.warn(`PAM rejected user "${username}": ${pamResult.error}`);
    }
    return { result: 'denied' };
  }

  // PAM helper is unavailable (not running, socket missing, timeout, etc.).
  // Fall back to direct LDAP only if LDAP servers are configured.
  if (!ldapConfigured()) {
    // No LDAP fallback available — surface a clear error rather than silently
    // returning 401 (which would imply wrong credentials rather than a config issue).
    console.error(
      `PAM helper unavailable (${pamResult.error}) and LDAP_HOST is not configured. ` +
      `Cannot authenticate user "${username}". ` +
      `Ensure the webssh-pam-helper service is running on the host: ` +
      `systemctl status webssh-pam-helper`,
    );
    return {
      result: 'unavailable',
      timedOut: pamResult.timedOut,
      error:
        'Authentication service unavailable. ' +
        'The PAM helper is not running and no LDAP fallback is configured. ' +
        'Please contact the system administrator.',
    };
  }

  // ── Step 3: Direct LDAP fallback ──────────────────────────────────────────
  console.warn(
    `PAM helper unavailable (${pamResult.error}). Falling back to direct LDAP for user "${username}".`,
  );
  const ldapResult = await authenticateViaLdap(username, password);
  if (ldapResult === 'ok') {
    return { result: 'ok', role: 'user' };
  }
  if (ldapResult === 'unreachable') {
    // Nothing checked the password, so do not say that it is wrong.
    return {
      result: 'unavailable',
      timedOut: pamResult.timedOut,
      error:
        'Authentication service unavailable. Your password could not be checked. ' +
        'Please contact the system administrator.',
    };
  }

  return { result: 'denied' };
}

export function registerAuthRoutes(app: Express, io: SocketIOServer): void {
  /**
   * POST /api/v1/auth/login
   * Body: { username: string, password: string }
   * Returns: { token: string, role: 'user' | 'admin', username: string }
   *
   * 401: wrong username or password
   * 429: too many failures (see rateLimit.ts); the password was not checked
   * 503: the password could not be checked
   */
  app.post('/api/v1/auth/login', async (req: Request, res: Response) => {
    const { username, password } = req.body as { username?: unknown; password?: unknown };

    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      return res.status(400).json({ error: 'username and password are required' });
    }

    try {
      const attempt = await beginLoginAttempt(username, clientAddress(req));
      if (attempt.waitSeconds > 0) {
        return res
          .status(429)
          .set('Retry-After', String(attempt.waitSeconds))
          .json({
            error: `Too many failed attempts. Try again in ${formatWait(attempt.waitSeconds)}.`,
          });
      }

      const check = await checkCredentials(username, password);
      if (check.result === 'denied') {
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      if (check.result === 'unavailable') {
        // A timeout still counts: otherwise a flood of guesses, which causes
        // timeouts, would never be limited.
        if (!check.timedOut) await attempt.notChecked();
        return res.status(503).json({ error: check.error });
      }
      await attempt.succeeded();
      const token = signLoginToken(username, check.role);
      return res.json({ token, role: check.role, username });
    } catch (err) {
      console.error(`[Auth] Login failed with an error: ${(err as Error).message}`);
      return res.status(503).json({ error: 'Login is temporarily unavailable. Please try again.' });
    }
  });

  /**
   * POST /api/v1/auth/logout
   * Header: Authorization: Bearer <token>
   * Revokes the token server-side (its jti is stored in Redis until the
   * token's expiry) and disconnects every socket and GUI stream that
   * authenticated with it.
   * SSH sessions are not terminated — they keep running as before.
   * Always returns 200 so the client can finish its local logout.
   */
  app.post('/api/v1/auth/logout', async (req: Request, res: Response) => {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
      try {
        const payload = await verifyLoginToken(authHeader.slice(7));
        await revokeToken(payload);
        closeXpraStreams(payload.jti);
        for (const name of AUTHENTICATED_NAMESPACES) {
          const sockets = await io.of(name).fetchSockets();
          for (const s of sockets) {
            if (s.data.auth?.jti !== payload.jti) continue;
            // Close the other tabs; the tree window shows the login page
            const { deviceId, treeWindow } = s.handshake.auth;
            if (!treeWindow) s.emit('force_close_tabs', { deviceId });
            s.disconnect(true);
          }
        }
      } catch {
        // Invalid, expired or already revoked: nothing to revoke.
      }
    }
    res.status(200).json({ message: 'Logged out' });
  });
}
