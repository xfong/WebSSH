import { Socket } from 'socket.io';
import { verifyLoginToken } from '../utils/tokens';

export type { AuthPayload } from '../utils/tokens';

/**
 * Socket.IO middleware that validates the login token passed in the
 * handshake auth object, including the logout revocation check.
 * Attaches the decoded payload to socket.data.auth for downstream use.
 */
export function authMiddleware(socket: Socket, next: (err?: Error) => void): void {
  const token = socket.handshake.auth?.token as string | undefined;

  if (!token) {
    return next(new Error('Authentication token missing'));
  }

  verifyLoginToken(token)
    .then((payload) => {
      socket.data.auth = payload;
      next();
    })
    .catch(() => next(new Error('Invalid or expired token')));
}
