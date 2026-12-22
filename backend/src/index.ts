import express from 'express';
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { registerAuthRoutes } from './auth/routes';
import { registerConfigRoutes } from './utils/configRoutes';
import { registerControlNamespace } from './ws/control';
import { registerTerminalNamespace } from './ws/terminal';
import { authMiddleware } from './middleware/auth';
import { JWT_SECRET, getAdminHash } from './utils/secrets';
import { restoreXpraSessions } from './xpra/manager';
import { removeDeadTerminals } from './session/sshSessionManager';
import { isAllowedOrigin } from './utils/origin';
import { handleXpraUpgrade } from './xpra/proxy';

// ── Startup validation ────────────────────────────────────────────────────────
// Fail fast with a clear error if required secrets are missing.
// Without JWT_SECRET every login attempt throws and hangs until nginx times out.
if (!JWT_SECRET) {
  console.error(
    'FATAL: JWT_SECRET is empty. ' +
    'Ensure docker/secrets/jwt_secret was written by setup.sh and is mounted ' +
    'at /run/secrets/jwt_secret inside the container. ' +
    'Re-run setup.sh to regenerate secrets.'
  );
  process.exit(1);
}
if (!getAdminHash()) {
  console.error(
    'FATAL: admin_hash is empty. ' +
    'Ensure docker/secrets/admin_hash was written by setup.sh and is mounted ' +
    'at /run/secrets/admin_hash inside the container. ' +
    'Re-run setup.sh to regenerate secrets.'
  );
  process.exit(1);
}

const PORT = parseInt(process.env.PORT || '3000', 10);

const app = express();
app.use(express.json());

// ── HTTP server + Socket.IO ───────────────────────────────────────────────────
const httpServer = http.createServer(app);
const io = new SocketIOServer(httpServer, {
  // No CORS: the frontend is served from the same origin. allowRequest also
  // covers WebSocket upgrades, which CORS does not, so another web site
  // cannot open sockets to this server from a visitor's browser.
  allowRequest: (req, callback) => {
    const ok = isAllowedOrigin(req);
    if (!ok) console.warn(`[Socket.IO] Rejected handshake from origin ${req.headers.origin}`);
    callback(null, ok);
  },
  // Allow both websocket and polling transports.
  // Socket.IO always starts with a polling handshake to exchange the session ID
  // before upgrading to WebSocket, even when the client requests websocket-only.
  // Restricting to ['websocket'] here causes the auth middleware to run on the
  // root namespace (which has no namespace middleware support in Socket.IO v4)
  // and prevents socket.data from being populated before namespace handlers fire.
  transports: ['websocket', 'polling'],
  // Engine.IO would otherwise close upgrades for other paths after a second,
  // including GUI streams. They are routed below instead.
  destroyUpgrade: false,
});

// ── GUI streams ───────────────────────────────────────────────────────────────
httpServer.on('upgrade', (req, socket, head) => {
  const url = req.url || '';
  if (url.startsWith('/socket.io/')) return; // handled by Socket.IO
  if (url.startsWith('/xpra-proxy/')) {
    void handleXpraUpgrade(req, socket, head);
  } else {
    socket.destroy();
  }
});

// ── REST routes ───────────────────────────────────────────────────────────────
// Registered after Socket.IO exists so logout can disconnect revoked sockets.
registerAuthRoutes(app, io);
registerConfigRoutes(app);

// ── WebSocket namespaces ──────────────────────────────────────────────────────
// Register authMiddleware on each namespace individually.
// In Socket.IO v4, io.use() middleware does NOT propagate to child namespaces;
// each namespace must register its own middleware for socket.data to be populated.
// The control namespace needs the full io server so it can broadcast
// force_close_tabs across all namespaces when the tree window closes.
registerControlNamespace(io, authMiddleware);
registerTerminalNamespace(io, authMiddleware);

// Restore Xpra session state from Redis before accepting connections, so a
// new terminal reuses a user's surviving Xpra display instead of allocating
// another port. A Redis failure here is logged but does not stop startup.
restoreXpraSessions()
  .catch((err) => console.error(`[Xpra] Failed to restore sessions: ${(err as Error).message}`))
  .then(removeDeadTerminals)
  .catch((err) => console.error(`[SSH] Failed to remove dead terminals: ${(err as Error).message}`))
  .finally(() => {
    httpServer.listen(PORT, () => {
      console.log(`WebSSH backend ${process.env.WEBSSH_VERSION || '(version unknown)'} listening on port ${PORT}`);
    });
  });
