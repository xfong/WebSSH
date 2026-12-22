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
 *   - Each session is assigned a number from XPRA_PORT_START..END, which
 *     appears in the /xpra-proxy/PORT/ URL; nothing listens on a TCP port with
 *     that number. The X display is chosen on the SSH host from those free.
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
import { redis, clearWindowMeta } from '../session/store';
import { makeHostVerifier } from '../ssh/hostKey';

// ── Configuration ─────────────────────────────────────────────────────────────

const SSH_HOST = process.env.SSH_HOST || 'host.docker.internal';
const SSH_PORT = parseInt(process.env.SSH_PORT || '22', 10);
const XPRA_PORT_START = parseInt(process.env.XPRA_PORT_START || '10000', 10);
const XPRA_PORT_END = parseInt(process.env.XPRA_PORT_END || '11000', 10);

/**
 * First X display number to try. Kept well above 10, where sshd starts
 * allocating displays for `ssh -X` logins.
 */
const FIRST_DISPLAY = 100;

/** How many display numbers to try before giving up. */
const DISPLAY_ATTEMPTS = 5;

/** Redis key for the set of in-use Xpra port numbers. */
const PORT_POOL_KEY = 'xpra:ports:used';

/** Redis key for a user's Xpra session metadata. */
const sessionKey = (username: string) => `xpra:session:${username}`;

/** Redis key for the known window list of a user's Xpra session. */
const windowsKey = (username: string) => `xpra:windows:${username}`;

// ── In-memory registry ────────────────────────────────────────────────────────

export interface XpraSession {
  username: string;
  display: number;   // X display number (e.g. 100 → :100)
  port: number;      // session number used in the proxy URL (not a TCP port)
  socketPath?: string; // Unix socket Xpra listens on (absent: pre-isolation session)
  nodeId: string;    // parent terminal nodeId
}

/** In-memory map: username → XpraSession */
const sessions = new Map<string, XpraSession>();

/**
 * Usernames whose session is not attached to a terminal: loaded from Redis at
 * startup, or left behind when the last terminal lost its connection.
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
 * If the user already has a running server it is shared.
 * Returns the XpraSession metadata.
 */
export async function startXpraSession(
  username: string,
  password: string,
  terminalNodeId: string,
): Promise<XpraSession> {
  const existing = sessions.get(username);

  if (existing) {
    // Check that the server is still running: the host may have rebooted, or
    // it may have crashed or been killed. A session without a socketPath was
    // started by a version that exposed Xpra on a TCP port; never reuse it.
    const alive = !!existing.socketPath &&
      await _isXpraRunning(username, password, existing.socketPath);

    // Started by this backend process and still running: share it as it is.
    if (alive && !unverified.has(username)) return existing;

    if (!alive) {
      Object.assign(existing, await _launchXpra(username, password, existing.port));
    }
    unverified.delete(username);

    // Attach to the new terminal and forget the old window list so the poller
    // re-adds every current window under the new terminal.
    existing.nodeId = terminalNodeId;
    await redis.set(sessionKey(username), JSON.stringify(existing));
    await redis.del(windowsKey(username));
    console.log(
      `[Xpra] ${alive ? 'Reattached to' : 'Relaunched'} session for ${username}: ` +
      `display :${existing.display}, port ${existing.port}`,
    );
    return existing;
  }

  const port = await allocateXpraPort();

  let launched: LaunchedXpra;
  try {
    launched = await _launchXpra(username, password, port);
  } catch (err) {
    // Do not leak the port if Xpra failed to start.
    await releaseXpraPort(port);
    throw err;
  }

  const session: XpraSession = { username, port, nodeId: terminalNodeId, ...launched };
  sessions.set(username, session);

  // Persist to Redis so the port survives backend restarts
  await redis.set(sessionKey(username), JSON.stringify(session));

  console.log(`[Xpra] Started session for ${username}: display :${session.display}, port ${port}`);
  return session;
}

/**
 * Checks whether the Xpra server on a socket is running. A wrong "no" is
 * costly: the server is then replaced, which ends the user's GUI applications.
 * So it must fail to answer several times, and if the check itself cannot be
 * made (e.g. SSH fails) this throws.
 */
async function _isXpraRunning(
  username: string,
  password: string,
  socketPath: string,
): Promise<boolean> {
  const out = await _sshExecWithPassword(username, password, _sh(socketPath, [
    // The kernel lists every open Unix socket here. If ours is missing, only
    // its file is left and there is nothing to wait for.
    'if [ -r /proc/net/unix ]; then grep -qF "$S" /proc/net/unix || { echo WEBSSH_STOPPED; exit 0; }; fi',
    'for t in 1 2 3; do ' +
      `${XPRA_INFO}; if echo "$I" | grep -q "^version="; then echo WEBSSH_RUNNING; exit 0; fi; ` +
      'sleep 1; done',
    'echo WEBSSH_STOPPED',
  ].join('; ')));
  if (/^WEBSSH_RUNNING$/m.test(out)) return true;
  if (/^WEBSSH_STOPPED$/m.test(out)) return false;
  throw new Error('Could not check whether Xpra is running');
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
 * Builds a command that runs a script with $S set to a socket path. Wrapped in
 * `sh -c` so it does not depend on the user's login shell; the script must not
 * contain single quotes or '!'.
 */
function _sh(socketPath: string, script: string): string {
  return `sh -c 'S="${socketPath}"; ${script}'`;
}

/**
 * Script for _sh() that stores the output of `xpra info` in $I. Judge it by
 * the output ("version=" is always present), not the exit status: the command
 * can crash while exiting, after printing a complete answer.
 */
const XPRA_INFO = 'I=$(timeout 10 xpra info "socket://$S" 2>/dev/null)';

interface LaunchedXpra {
  display: number;
  socketPath: string;
}

/**
 * Starts an Xpra daemon on the SSH host as the user, on the first usable X
 * display. Uses the password: this runs before the user's SSH shell exists.
 */
async function _launchXpra(
  username: string,
  password: string,
  port: number,
): Promise<LaunchedXpra> {
  // A new server hands out window IDs afresh, so names saved under the IDs of
  // an earlier server must not be reused.
  await clearWindowMeta(username);

  // Give each session number its own displays, so that users starting at the
  // same time do not compete for one.
  const rangeSize = XPRA_PORT_END - XPRA_PORT_START + 1;
  const candidates = Array.from(
    { length: DISPLAY_ATTEMPTS },
    (_, i) => FIRST_DISPLAY + (port - XPRA_PORT_START) + i * rangeSize,
  );

  const start = [
    'timeout 20 xpra start ":$n"',
    // The only listener. Do not add --bind-tcp or --bind=auto; see the header.
    '--bind="$S"',
    '--socket-permissions=600',
    // Needed for WebSocket support; the client files are served by nginx.
    '--html=on',
    '--http-scripts=off',
    '--daemon=yes',
    '--exit-with-children=no',
    // Several tabs, and an admin, may view the session at the same time.
    '--sharing=yes',
    '--start-via-proxy=no',
    '--mdns=no',
    '--notifications=no',
    '--bell=no',
    '--pulseaudio=no',
    '--speaker=off',
    '--microphone=off',
  ].join(' ');

  const tryDisplay = [
    'X="/tmp/.X11-unix/X$n"',
    'if [ -e "$X" ] || [ -e "/tmp/.X$n-lock" ]; then echo "display :$n is in use" >&2; continue; fi',
    // A socket left by a crash would look like a running server.
    'rm -f "$S"',
    start,
    // Xpra opens its socket before the X server is up, so wait for both, and
    // check that the display belongs to this user.
    'i=0; while [ $i -lt 20 ]; do ' +
      'if [ -S "$S" ] && [ -S "$X" ] && [ -O "$X" ]; then echo "WEBSSH_XPRA=$n:$S"; exit 0; fi; ' +
      'sleep 0.5; i=$((i+1)); done',
    'echo "Xpra did not start on display :$n" >&2',
    'tail -n 5 "$XDG_RUNTIME_DIR/xpra/$n/server.log" >&2',
    'pkill -u "$U" -f "xpr[a] start :$n "',
  ].join('; ');

  // The host name is part of the path because home directories may be shared
  // between machines.
  const out = await _sshExecWithPassword(username, password, _sh(
    `$HOME/.xpra/webssh-$(uname -n)-${port}.sock`,
    [
      'command -v xpra >/dev/null || { echo "xpra is not installed" >&2; exit 1; }',
      'umask 077; mkdir -p "$HOME/.xpra" && chmod 700 "$HOME/.xpra" || exit 1',
      // Without a runtime directory Xpra uses /tmp/xpra, which belongs to the
      // first user who starts it and is not writable by anyone else.
      '[ -n "$XDG_RUNTIME_DIR" ] && [ -w "$XDG_RUNTIME_DIR" ] || ' +
        '{ XDG_RUNTIME_DIR="$HOME/.xpra/run-$(uname -n)"; mkdir -p "$XDG_RUNTIME_DIR" || exit 1; export XDG_RUNTIME_DIR; }',
      // Stop servers WebSSH started for this user earlier and lost track of.
      // "[a]" keeps the pattern from matching this command itself.
      'U=$(id -u)',
      'pkill -u "$U" -f "xpr[a] start :[0-9]+ --bind(-tcp=172[.]18[.]0[.]1:|=.*/webssh-$(uname -n)-)" && sleep 2',
      `for n in ${candidates.join(' ')}; do ${tryDisplay}; done`,
      'exit 1',
    ].join('; '),
  ));

  const m = out.match(/^WEBSSH_XPRA=(\d+):(\/.+)$/m);
  if (!m) throw new Error('Xpra did not report a display');
  // The path is placed inside shell quotes by _sh().
  if (/['"$`\\!]/.test(m[2])) throw new Error(`Unsupported characters in path ${m[2]}`);
  return { display: parseInt(m[1], 10), socketPath: m[2] };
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

  if (client && session.socketPath) {
    try {
      await _sshExecOnClient(client, _sh(session.socketPath, 'xpra stop "socket://$S"'));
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
  failingSince.delete(username);
  await redis.del(sessionKey(username));
  await redis.del(windowsKey(username));
  await clearWindowMeta(username);
  await releaseXpraPort(session.port);
  console.log(`[Xpra] Stopped session for ${username}`);
}

/**
 * Marks a user's Xpra session as no longer attached to a terminal, without
 * stopping it. The next terminal the user opens checks and re-attaches it.
 */
export function detachXpraSession(username: string): void {
  if (sessions.has(username)) unverified.add(username);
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
 * Returns null if Xpra did not answer, which says nothing about its windows.
 */
export async function listXpraWindows(
  username: string,
  client: SSHClient,
): Promise<XpraWindow[] | null> {
  const session = sessions.get(username);
  if (!session?.socketPath) return null;

  try {
    const output = await _sshExecOnClient(
      client,
      _sh(
        session.socketPath,
        `${XPRA_INFO}; echo "$I" | grep -E "^(version|windows\\.[0-9]+\\.title)="`,
      ),
    );
    if (!/^version=/m.test(output)) return null;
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
    return null;
  }
}

/**
 * Asks a window to close, like clicking the × on its title bar: the
 * application may prompt to save first, so it can stay open.
 * Throws if Xpra did not answer.
 */
export async function requestCloseXpraWindow(
  username: string,
  wid: number,
  client: SSHClient,
): Promise<void> {
  const session = sessions.get(username);
  if (!session?.socketPath) throw new Error('no Xpra session');
  // Judged by its output, as for XPRA_INFO
  const output = await _sshExecOnClient(
    client,
    _sh(session.socketPath, `timeout 10 xpra control "socket://$S" close ${wid} 2>&1`),
  );
  // "does not exist": it has just closed by itself
  if (!/requested window|does not exist/.test(output)) {
    throw new Error(`xpra control failed: ${output.trim().slice(-200)}`);
  }
}

/**
 * How long checks must keep failing before a user's windows are treated as
 * gone. A short failure is usually a busy host; a long one means that Xpra has
 * stopped. Timed rather than counted, because a check can take from under a
 * second to 10 seconds to fail.
 */
const GONE_AFTER_MS = 20000;

/** When checks started failing (Unix ms), by username. */
const failingSince = new Map<string, number>();

/**
 * Compares the current window list against the previously known list stored
 * in Redis. Returns arrays of new and closed windows.
 */
export async function diffXpraWindows(
  username: string,
  client: SSHClient,
): Promise<{ added: XpraWindow[]; removed: XpraWindow[] }> {
  let current = await listXpraWindows(username, client);
  if (current === null) {
    const since = failingSince.get(username);
    if (since === undefined) {
      failingSince.set(username, Date.now());
      console.warn(`[Xpra] No answer from Xpra for ${username}`);
      return { added: [], removed: [] };
    }
    if (Date.now() - since < GONE_AFTER_MS) return { added: [], removed: [] };
    current = [];
  } else {
    failingSince.delete(username);
  }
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
