import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { JWT_SECRET } from './secrets';
import { redis } from '../session/store';

/**
 * Login token issuing, verification and revocation.
 *
 * Every login token carries a unique ID (jti). Logging out records the jti
 * in Redis until the token would have expired anyway; verifyLoginToken()
 * rejects revoked tokens. Tokens without a jti (issued by older versions)
 * are rejected, so users are asked to sign in again once after upgrading.
 */

export const LOGIN_TOKEN_TTL = '12h';

export interface AuthPayload {
  username: string;
  role: 'user' | 'admin';
  jti: string;
  exp: number;
}

const revokedKey = (jti: string) => `auth:revoked:${jti}`;

/** Signs a new login token with a fresh jti. */
export function signLoginToken(username: string, role: 'user' | 'admin'): string {
  return jwt.sign({ username, role }, JWT_SECRET, {
    expiresIn: LOGIN_TOKEN_TTL,
    jwtid: randomUUID(),
  });
}

/** True if the token ID has been revoked by a logout. */
export async function isRevoked(jti: string): Promise<boolean> {
  return (await redis.exists(revokedKey(jti))) === 1;
}

/**
 * Verifies a login token's signature and expiry and checks that it has not
 * been revoked. Throws on any failure.
 */
export async function verifyLoginToken(token: string): Promise<AuthPayload> {
  const payload = jwt.verify(token, JWT_SECRET) as AuthPayload;
  if (!payload.jti) throw new Error('Token has no ID');
  if (await isRevoked(payload.jti)) throw new Error('Token has been revoked');
  return payload;
}

/** Revokes a token ID until the token's own expiry time. */
export async function revokeToken(payload: AuthPayload): Promise<void> {
  const ttl = Math.max(payload.exp - Math.floor(Date.now() / 1000), 1);
  await redis.set(revokedKey(payload.jti), '1', 'EX', ttl);
}
