/**
 * xpra/manager.ts
 *
 * Manages per-user Xpra sessions running on the SSH host.
 *
 * Architecture:
 *   - When a terminal session starts, an Xpra server is launched on the SSH
 *     host as the user via SSH. It listens ONLY on a Unix socket in the user's
 *     home directory (mode 0600), so other accounts on the host cannot reach
 *     it. It must never listen on TCP or use Xpra's default "--bind=auto",
 *     which adds an abstract socket that every local user can connect to.
 *   - The backend tunnels browser WebSockets to that socket through the
 *     user's own SSH connection (see xpra/proxy.ts).
 *   - Each session is assigned a number from XPRA_PORT_START..END. It selects
 *     the X display and appears in the /xpra-proxy/PORT/ URL; nothing listens
 *     on a TCP port with that number.
 *   - A background poller detects new X11 windows and creates child nodes in
 *     the session tree, broadcasting real-time tree updates to all clients.
 *   - When a terminal session is closed, the Xpra server is stopped via SSH.
 *
 * Only startXpraSession() needs the user's password (it runs before the
 * user's SSH shell exists). Polling and stopping reuse the SSH connection of
 * one of the user's live terminal sessions, so the password never has to be
 * kept after the terminal is created.
 */

import { Client as SSHClient } from 'ssh2';
import { redis } from '../session/store';
import { makeHostVerifier } from '../ssh/hostKey';

// ── Configuration ─────────────────────────────────────────────────────────────

const SSH_HOST = process.env.SSH_HOST || 'host.docker.internal';
const SSH_PORT = parseInt(process.env.SSH_PORT || '22', 10);
const XPRA_PORT_START = parseInt(process.env.XPRA_PORT_START || '10000', 10);
const XPRA_PORT_END = parseInt(process.env.XPRA_PORT_END || '11000', 10);

/** Redis key for the set of in-use Xpra port numbers. */
const PORT_POOL_KEY = 'xpra:ports:used';

/** Redis key for a user's Xpra session metadata. */
const sessionKey = (username: string) => `xpra:session:${username}`;

/** Redis key for the known window list of a user's Xpra session. */
const windowsKey = (username: string) => `xpra:windows:${username}`;

// ── In-memory registry ────────────────────────────────────────────────────────

export interface XpraSession {
  username: string;
  display: number;   // X display number (e.g. 10 → :10)
  port: number;      // session number used in the proxy URL (not a TCP port)
  socketPath?: string; // Unix socket Xpra listens on (absent: pre-isolation session)
  nodeId: string;    // parent terminal nodeId
}

/** In-memory map: username → XpraSession */
const sessions = new Map<string, XpraSession>();

/**
 * Usernames whose session was loaded from Redis at startup and has not yet
 * been confirmed to still be running on the SSH host.
 */
const unverified = new Set<string>();

// ── Port allocation ───────────────────────────────────────────────────────────

export async function allocateXpraPort(): Promise<number> {
  for (let port = XPRA_PORT_START; port <= XPRA_PORT_END; port++) {
    const added = await redis.sadd(PORT_POOL_KEY, port);
    if (added === 1) return port;
  }
  throw new Error('No available Xpra ports');
}

export async function releaseXpraPort(port: number): Promise<void> {
  await redis.srem(PORT_POOL_KEY, port);
}

/** True if the port lies inside the configured Xpra port range. */
export function isXpraPort(port: number): boolean {
  return Number.isInteger(port) && port >= XPRA_PORT_START && port <= XPRA_PORT_END;
}

// ── Session lifecycle ─────────────────────────────────────────────────────────

/**
 * Starts an Xpra server on the SSH host as the given user.
 * The display number is derived from the port offset.
 * Returns the XpraSession metadata.
 */
export async function startXpraSession(
  username: string,
  password: string,
  terminalNodeId: string,
): Promise<XpraSession> {
  const existing = sessions.get(username);

  if (existing && !unverified.has(username)) {
    // Live session started by this backend process: share it.
    return existing;
  }

  if (existing) {
    // Session restored from Redis after a backend restart. The daemon may or
    // may not still be running (e.g. the host rebooted). Check, and relaunch
    // on the same display/port if it is gone.
    //
    // A session without a socketPath was started by a version that exposed
    // Xpra on a TCP port. Never reuse it: stop it and start an isolated one.
    let alive = false;
    if (existing.socketPath) {
      const out = await _sshExecWithPassword(
        username, password,
        _sh(existing.display, 'xpra info "socket://$S" >/dev/null 2>&1 && echo WEBSSH_ALIVE'),
      ).catch(() => '');
      alive = out.includes('WEBSSH_ALIVE');
    } else {
      await _sshExecWithPassword(
        username, password, `xpra stop :${existing.display}`,
      ).catch(() => '');
    }

    if (!alive) {
      existing.socketPath = await _launchXpra(username, password, existing.display);
    }
    unverified.delete(username);

    // The terminal it was attached to died with the old backend process.
    // Attach to the new terminal and forget the old window list so the poller
    // re-adds every current window under the new terminal.
    existing.nodeId = terminalNodeId;
    await redis.set(sessionKey(username), JSON.stringify(existing));
    await redis.del(windowsKey(username));
    console.log(
      `[Xpra] ${alive ? 'Reattached to' : 'Relaunched'} restored session for ${username}: ` +
      `display :${existing.display}, port ${existing.port}`,
    );
    return existing;
  }

  const port = await allocateXpraPort();
  const display = port - XPRA_PORT_START + 10; // :10, :11, ...

  let socketPath: string;
  try {
    socketPath = await _launchXpra(username, password, display);
  } catch (err) {
    // Do not leak the port if Xpra failed to start.
    await releaseXpraPort(port);
    throw err;
  }

  const session: XpraSession = {
    username, display, port, socketPath, nodeId: terminalNodeId,
  };
  sessions.set(username, session);

  // Persist to Redis so the port survives backend restarts
  await redis.set(sessionKey(username), JSON.stringify(session));

  console.log(`[Xpra] Started session for ${username}: display :${display}, port ${port}`);
  return session;
}

/**
 * Re-attaches a user's Xpra session to another terminal node, e.g. when the
 * terminal it hung under is closed while the user has other terminals.
 * Clears the known window list so the poller re-adds every current window
 * under the new terminal.
 */
export async function reassignXpraParent(username: string, terminalNodeId: string): Promise<void> {
  const session = sessions.get(username);
  if (!session) return;
  session.nodeId = terminalNodeId;
  await redis.set(sessionKey(username), JSON.stringify(session));
  await redis.del(windowsKey(username));
}

/**
 * Builds a command that runs a script with $S set to the path of the user's
 * Xpra socket. The host name is part of the path because home directories may
 * be shared between machines. Wrapped in `sh -c` so it does not depend on the
 * user's login shell; the script must not contain single quotes or '!'.
 */
function _sh(display: number, script: string): string {
  return `sh -c 'S="$HOME/.xpra/webssh-$(uname -n)-${display}.sock"; ${script}'`;
}

/**
 * Starts an Xpra daemon on the SSH host as the user and returns the path of
 * the Unix socket it listens on. Uses the password: this runs before the
 * user's SSH shell exists.
 */
async function _launchXpra(username: string, password: string, display: number): Promise<string> {
  const start = [
    'xpra', 'start', `:${display}`,
    // The only listener. Do not add --bind-tcp or --bind=auto; see the header.
    '--bind="$S"',
    '--socket-permissions=600',
    // Needed for WebSocket support; the client files are served by nginx.
    '--html=on',
    '--http-scripts=off',
    '--daemon=yes',
    '--exit-with-children=no',
    '--start-via-proxy=no',
    '--mdns=no',
    '--notifications=no',
    '--bell=no',
    '--pulseaudio=no',
    '--speaker=off',
    '--microphone=off',
  ].join(' ');

  const out = await _sshExecWithPassword(username, password, _sh(display, [
    'umask 077; mkdir -p "$HOME/.xpra" && chmod 700 "$HOME/.xpra" || exit 1',
    // A socket left by a crash would look like a running server.
    'rm -f "$S"',
    `${start} || exit 1`,
    'i=0; until [ -S "$S" ] || [ $i -ge 20 ]; do sleep 0.5; i=$((i+1)); done',
    '[ -S "$S" ] && echo "WEBSSH_SOCKET=$S"',
  ].join('; ')));

  const m = out.match(/^WEBSSH_SOCKET=(\/.+)$/m);
  if (!m) throw new Error(`Xpra did not start on display :${display}`);
  return m[1];
}

/**
 * Stops the Xpra server for a user and releases the port.
 * @param client  A live SSH connection for the user (from one of their
 *                terminal sessions), used to run `xpra stop`. If none is
 *                available the remote server cannot be stopped; the port is
 *                still released and a warning is logged.
 */
export async function stopXpraSession(username: string, client?: SSHClient): Promise<void> {
  const session = sessions.get(username);
  if (!session) return;

  if (client) {
    try {
      await _sshExecOnClient(client, _sh(session.display, 'xpra stop "socket://$S"'));
    } catch {
      // Ignore — session may already be gone
    }
  } else {
    console.warn(
      `[Xpra] No live SSH connection for ${username}; cannot run "xpra stop :${session.display}".`,
    );
  }

  sessions.delete(username);
  unverified.delete(username);
  await redis.del(sessionKey(username));
  await redis.del(windowsKey(username));
  await releaseXpraPort(session.port);
  console.log(`[Xpra] Stopped session for ${username}`);
}

/**
 * Returns the XpraSession for a user, or null if none exists.
 */
export function getXpraSession(username: string): XpraSession | null {
  return sessions.get(username) ?? null;
}

/**
 * Returns the Xpra port currently recorded for a user, or null.
 * Reads Redis rather than the in-memory map so the answer survives a backend
 * restart for as long as the session metadata does.
 */
export async function getXpraPortForUser(username: string): Promise<number | null> {
  const raw = await redis.get(sessionKey(username));
  if (!raw) return null;
  try {
    return (JSON.parse(raw) as XpraSession).port ?? null;
  } catch {
    return null;
  }
}

// ── Window detection ──────────────────────────────────────────────────────────

export interface XpraWindow {
  wid: number;
  title: string;
}

/**
 * Lists the current windows in a user's Xpra session via SSH.
 * Returns an empty array if the session is not running or the command fails.
 */
export async function listXpraWindows(
  username: string,
  client: SSHClient,
): Promise<XpraWindow[]> {
  const session = sessions.get(username);
  if (!session) return [];

  try {
    const output = await _sshExecOnClient(
      client,
      _sh(
        session.display,
        'xpra info "socket://$S" 2>/dev/null | grep -E "^windows\\.[0-9]+\\.title=" || true',
      ),
    );
    // Parse lines like: windows.4194314.title=xclock
    const windows: XpraWindow[] = [];
    for (const line of output.split('\n')) {
      const m = line.match(/^windows\.(\d+)\.title=(.+)$/);
      if (m) {
        windows.push({ wid: parseInt(m[1], 10), title: m[2].trim() });
      }
    }
    return windows;
  } catch {
    return [];
  }
}

/**
 * Compares the current window list against the previously known list stored
 * in Redis. Returns arrays of new and closed windows.
 */
export async function diffXpraWindows(
  username: string,
  client: SSHClient,
): Promise<{ added: XpraWindow[]; removed: XpraWindow[] }> {
  const current = await listXpraWindows(username, client);
  const currentMap = new Map(current.map((w) => [w.wid, w]));

  const rawPrev = await redis.get(windowsKey(username));
  const prev: XpraWindow[] = rawPrev ? JSON.parse(rawPrev) : [];
  const prevMap = new Map(prev.map((w) => [w.wid, w]));

  const added = current.filter((w) => !prevMap.has(w.wid));
  const removed = prev.filter((w) => !currentMap.has(w.wid));

  // Persist the updated window list
  await redis.set(windowsKey(username), JSON.stringify(current));

  return { added, removed };
}

// ── Restore sessions on restart ───────────────────────────────────────────────

/**
 * Restores in-memory session state from Redis after a backend restart, and
 * reconciles the port pool. Called once at startup from index.ts.
 *
 * Restored sessions are marked unverified: the next new_terminal for that
 * user checks whether the daemon is still running and relaunches it on the
 * same display/port if not. Ports in the pool that no session owns (leaked
 * by crashes or older versions) are released.
 */
export async function restoreXpraSessions(): Promise<void> {
  const ownedPorts = new Set<number>();
  const keys = await redis.keys('xpra:session:*');
  for (const key of keys) {
    const raw = await redis.get(key);
    if (!raw) continue;
    try {
      const session = JSON.parse(raw) as XpraSession;
      sessions.set(session.username, session);
      unverified.add(session.username);
      ownedPorts.add(session.port);
      // Make sure the port is marked in use even if the pool lost it.
      await redis.sadd(PORT_POOL_KEY, session.port);
      console.log(`[Xpra] Restored session for ${session.username} (port ${session.port})`);
    } catch {
      await redis.del(key);
    }
  }

  const pooled = await redis.smembers(PORT_POOL_KEY);
  const stale = pooled.filter((p) => !ownedPorts.has(parseInt(p, 10)));
  if (stale.length > 0) {
    await redis.srem(PORT_POOL_KEY, ...stale);
    console.log(`[Xpra] Released ${stale.length} unowned port(s): ${stale.join(', ')}`);
  }
}

// ── Private helpers ───────────────────────────────────────────────────────────

/**
 * Runs a command over an existing SSH connection and returns stdout.
 * The connection is left open (it belongs to a terminal session).
 */
function _sshExecOnClient(client: SSHClient, command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    client.exec(command, (err, stream) => {
      if (err) return reject(err);
      let stdout = '';
      let stderr = '';
      stream.on('data', (d: Buffer) => { stdout += d.toString(); });
      stream.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
      stream.on('close', (code: number) => {
        if (code !== 0 && stderr) {
          reject(new Error(`SSH command failed (exit ${code}): ${stderr.trim()}`));
        } else {
          resolve(stdout);
        }
      });
    });
  });
}

/**
 * Opens a one-off SSH connection as the given user, runs a command, and
 * closes the connection. Returns stdout. The password is used only for this
 * connection and is not retained.
 */
function _sshExecWithPassword(username: string, password: string, command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = new SSHClient();

    client.on('ready', () => {
      _sshExecOnClient(client, command)
        .then(resolve, reject)
        .finally(() => client.end());
    });

    client.on('error', reject);

    client.connect({
      host: SSH_HOST,
      port: SSH_PORT,
      username,
      password,
      readyTimeout: 10000,
      hostVerifier: makeHostVerifier(SSH_HOST, SSH_PORT),
    });
  });
}
