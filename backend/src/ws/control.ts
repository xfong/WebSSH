/**
 * control.ts — WebSocket namespace for session tree management.
 *
 * Responsibilities:
 *   - Serve the session hierarchy tree to users and admin in real-time.
 *   - Handle new_terminal: create the node, start the persistent SSH session,
 *     and start the Xpra server for the user.
 *   - Handle close_node: terminate the SSH session, stop Xpra, remove the node;
 *     or, for a GUI window, ask its application to close it.
 *   - Handle admin_terminate: graceful or force-kill sessions per node or per user.
 *   - Handle disconnect (tree window close): signal all device tabs to close.
 *   - Poll Xpra for new/closed GUI windows and update the session tree in real-time.
 *
 * The password is used only while handling new_terminal (to start Xpra and
 * open the SSH session) and is not stored anywhere afterwards. Later Xpra
 * commands (window polling, shutdown) run over the SSH connection of one of
 * the user's live terminal sessions.
 */

import { Server as SocketIOServer, Namespace, Socket } from 'socket.io';
import {
  buildUserTree,
  createNode,
  deleteNode,
  renameNode,
  getAllActiveUsers,
  getUserNodes,
  getNode,
  getChildNodes,
  SessionNode,
  cleanName,
  nameFromTitle,
  nodeLabel,
  nextSeq,
  getWindowMeta,
  setWindowMeta,
  deleteWindowMeta,
  NAME_MAX_LENGTH,
} from '../session/store';
import {
  startSession,
  terminateSession,
  terminateAllUserSessions,
  hasSession,
  getUserSSHClient,
  onSessionEnded,
} from '../session/sshSessionManager';
import {
  startXpraSession,
  stopXpraSession,
  detachXpraSession,
  getXpraSession,
  diffXpraWindows,
  requestCloseXpraWindow,
  reassignXpraParent,
  XpraWindow,
} from '../xpra/manager';
import { AuthPayload } from '../middleware/auth';

// ── Xpra window poller ────────────────────────────────────────────────────────
// Maps username → xpraWindow nodeId (keyed by wid)
const _xpraWindowNodes = new Map<string, Map<number, string>>(); // username → (wid → nodeId)

/**
 * How long after a tree window disconnects to close the device's other tabs,
 * unless it is back by then: it was only refreshed or briefly offline.
 */
const TREE_WINDOW_GRACE_MS = 10000;

/** Set by registerControlNamespace; used by the window poller. */
let _forceCloseNodes: (nodeIds: string[]) => void = () => {};

// ── Tree broadcast helpers ────────────────────────────────────────────────────

async function broadcastTree(ns: Namespace, username: string): Promise<void> {
  const tree = await buildUserTree(username);
  ns.to(`user:${username}`).emit('tree_update', { username, tree });
  ns.to('admin').emit('tree_update', { username, tree });
}

async function broadcastFullAdminTree(ns: Namespace): Promise<void> {
  const users = await getAllActiveUsers();
  const fullTree: Record<string, unknown> = {};
  for (const u of users) {
    fullTree[u] = await buildUserTree(u);
  }
  ns.to('admin').emit('admin_tree_update', { tree: fullTree });
}

// ── Xpra window polling ───────────────────────────────────────────────────────

/**
 * Polls Xpra for new/closed windows for a user and updates the session tree.
 * Called on a 3-second interval while the user has an active Xpra session.
 */
async function _pollXpraWindows(
  ns: Namespace,
  username: string,
  terminalNodeId: string,
): Promise<void> {
  // Run `xpra info` over one of the user's live SSH connections.
  const client = getUserSSHClient(username);
  if (!client) return;

  const xpraSession = getXpraSession(username);
  if (!xpraSession) return;

  try {
    const { added, removed } = await diffXpraWindows(username, client);

    let changed = false;

    // Create nodes for newly appeared windows
    for (const win of added) {
      // A window seen before (e.g. before a backend restart, or under another
      // terminal) keeps its number and name; a new one gets the next number
      // and its title as its name.
      let meta = await getWindowMeta(username, win.wid);
      if (!meta) {
        meta = { seq: await nextSeq(username), name: nameFromTitle(win.title) };
        await setWindowMeta(username, win.wid, meta);
      }
      // Attach under the session's current parent terminal (it can change
      // when that terminal closes; see _beforeTerminalCloses).
      const node = await createNode(
        username, 'xpra', xpraSession.nodeId || terminalNodeId, meta.name,
        { seq: meta.seq, xpraPort: xpraSession.port, wid: win.wid },
      );
      if (!_xpraWindowNodes.has(username)) {
        _xpraWindowNodes.set(username, new Map());
      }
      _xpraWindowNodes.get(username)!.set(win.wid, node.nodeId);
      console.log(`[Xpra] New window for ${username}: "${win.title}" as "${nodeLabel(node)}" → node ${node.nodeId}`);
      changed = true;
    }

    // Remove nodes for windows that have closed
    for (const win of removed) {
      await deleteWindowMeta(username, win.wid);
      const widMap = _xpraWindowNodes.get(username);
      if (!widMap) continue;
      const nodeId = widMap.get(win.wid);
      if (nodeId) {
        await deleteNode(nodeId);
        _forceCloseNodes([nodeId]);
        widMap.delete(win.wid);
        console.log(`[Xpra] Window closed for ${username}: wid ${win.wid} → node ${nodeId}`);
        changed = true;
      }
    }

    if (changed) {
      await broadcastTree(ns, username);
    }
  } catch (err) {
    // Polling errors are non-fatal — log and continue
    console.warn(`[Xpra] Poll error for ${username}: ${(err as Error).message}`);
  }
}

// ── Per-user Xpra poll intervals ──────────────────────────────────────────────
const _pollIntervals = new Map<string, ReturnType<typeof setInterval>>();

/** Checks in progress, by username. */
const _activePolls = new Map<string, Promise<void>>();

/** Longest wait for a check in progress when polling stops. */
const POLL_STOP_TIMEOUT_MS = 5000;

function _startPolling(ns: Namespace, username: string, terminalNodeId: string): void {
  if (_pollIntervals.has(username)) return; // already polling
  const interval = setInterval(() => {
    // On a busy host a check can outlast the interval. Overlapping checks
    // would add the same window twice.
    if (_activePolls.has(username)) return;
    const poll = _pollXpraWindows(ns, username, terminalNodeId)
      .finally(() => _activePolls.delete(username));
    _activePolls.set(username, poll);
  }, 3000);
  _pollIntervals.set(username, interval);
  console.log(`[Xpra] Started window polling for ${username}`);
}

/**
 * Stops polling and waits for a check in progress, which could otherwise add
 * windows under a terminal that is being closed.
 */
async function _stopPolling(username: string): Promise<void> {
  const interval = _pollIntervals.get(username);
  if (interval) {
    clearInterval(interval);
    _pollIntervals.delete(username);
    console.log(`[Xpra] Stopped window polling for ${username}`);
  }
  const active = _activePolls.get(username);
  if (active) {
    await Promise.race([active, new Promise((r) => setTimeout(r, POLL_STOP_TIMEOUT_MS))]);
  }
}

// ── Namespace registration ────────────────────────────────────────────────────

export function registerControlNamespace(
  io: SocketIOServer,
  middleware: (socket: Socket, next: (err?: Error) => void) => void,
): void {
  const ns: Namespace = io.of('/ws/control');
  const terminalNs: Namespace = io.of('/ws/terminal');
  ns.use(middleware);

  /**
   * Tells every tab showing one of these nodes to close: terminal tabs (on
   * /ws/terminal) and GUI window tabs (on /ws/control, see watchNodeId).
   */
  const forceCloseNodes = (nodeIds: string[]): void => {
    for (const nodeId of nodeIds) {
      const payload = { nodeId };
      ns.to(`node:${nodeId}`).emit('force_close_tabs', payload);
      terminalNs.to(`node:${nodeId}`).emit('force_close_tabs', payload);
    }
  };
  _forceCloseNodes = forceCloseNodes;

  // A terminal ended by itself: the user typed `exit`, or the SSH connection
  // was lost. Remove it from the tree as if it had been closed there.
  onSessionEnded(async ({ nodeId, username, client, shellExited }) => {
    const node = await getNode(nodeId);
    if (!node) return;

    await _beforeTerminalCloses(ns, node, shellExited ? client : null);
    const closed = await _collectSubtree(nodeId);
    await deleteNode(nodeId);
    await broadcastTree(ns, username);
    // After a lost connection leave the tab open, so the user sees why
    forceCloseNodes(shellExited ? closed : closed.filter((id) => id !== nodeId));
  });

  ns.on('connection', async (socket: Socket) => {
    const auth = socket.data.auth as AuthPayload;

    if (auth.role === 'admin') {
      socket.join('admin');
      await broadcastFullAdminTree(ns);
    } else {
      socket.join(`user:${auth.username}`);
      const tree = await buildUserTree(auth.username);
      socket.emit('tree_update', { username: auth.username, tree });
    }

    // Join device room for targeted close signals. The tree window gets a room
    // of its own, so that it is never told to close with the other tabs.
    const deviceId = socket.handshake.auth?.deviceId as string | undefined;
    const isTreeWindow = socket.handshake.auth?.treeWindow === true;
    if (deviceId) {
      socket.join(isTreeWindow ? `tree:${deviceId}` : `device:${deviceId}`);
    }

    // A page showing a single node (the GUI window tab) passes its nodeId so
    // it receives force_close_tabs when that node is closed elsewhere.
    const watchNodeId = socket.handshake.auth?.nodeId as string | undefined;
    if (watchNodeId) {
      const watched = await getNode(watchNodeId);
      if (watched && (auth.role === 'admin' || watched.username === auth.username)) {
        socket.join(`node:${watchNodeId}`);
      }
    }

    // ── request_tree ────────────────────────────────────────────────────────
    socket.on('request_tree', async () => {
      if (auth.role === 'admin') {
        await broadcastFullAdminTree(ns);
      } else {
        const tree = await buildUserTree(auth.username);
        socket.emit('tree_update', { username: auth.username, tree });
      }
    });

    // ── new_terminal ────────────────────────────────────────────────────────
    socket.on('new_terminal', async (data: { password?: string }) => {
      if (auth.role === 'admin') return; // admin cannot create terminals

      if (!data.password) {
        socket.emit('error', { message: 'Password is required to start a terminal session.' });
        return;
      }

      // Create the node in the session store: "<number>: Terminal"
      const node = await createNode(
        auth.username, 'terminal', null, 'Terminal', { seq: await nextSeq(auth.username) },
      );

      // Start Xpra server for this user BEFORE opening the SSH PTY so we know
      // the display number to set in the shell environment via DISPLAY=:N.
      let xpraEnv: Record<string, string> | undefined;
      let notice: string | undefined;
      try {
        const xpraSession = await startXpraSession(auth.username, data.password, node.nodeId);
        xpraEnv = { DISPLAY: `:${xpraSession.display}` };
        _startPolling(ns, auth.username, node.nodeId);
      } catch (err) {
        // Xpra failure is non-fatal — terminal still works without X11, but
        // tell the user why GUI applications will not open.
        notice = 'GUI applications are not available in this terminal because Xpra could not be ' +
          'started. The reason is in the WebSSH server log.';
        console.warn(`[Xpra] Failed to start session for ${auth.username}: ${(err as Error).message}`);
      }

      // Start the persistent SSH session with DISPLAY set to the Xpra virtual display.
      // The password is used here and is not stored after this handler returns.
      try {
        await startSession(node.nodeId, auth.username, data.password, 80, 24, xpraEnv, notice);
      } catch (err) {
        await deleteNode(node.nodeId);
        socket.emit('error', {
          message: `SSH connection failed: ${(err as Error).message}`,
        });
        return;
      }

      await broadcastTree(ns, auth.username);
      socket.emit('terminal_created', { nodeId: node.nodeId, name: nodeLabel(node) });
    });

    // ── rename_node ─────────────────────────────────────────────────────────
    socket.on('rename_node', async (data: { nodeId: string; newName: unknown }) => {
      if (typeof data?.nodeId !== 'string') return;
      const node = await getNode(data.nodeId);
      if (!node) return;
      if (auth.role !== 'admin' && node.username !== auth.username) return;

      const name = cleanName(data.newName);
      if (name === null) {
        socket.emit('error', { message: `A name must be 1 to ${NAME_MAX_LENGTH} characters long.` });
        await broadcastTree(ns, node.username); // put the old name back on screen
        return;
      }
      await renameNode(data.nodeId, name);
      await broadcastTree(ns, node.username);
    });

    // ── close_node ──────────────────────────────────────────────────────────
    socket.on('close_node', async (data: { nodeId: string }) => {
      const node = await getNode(data.nodeId);
      if (!node) return;
      if (auth.role !== 'admin' && node.username !== auth.username) return;

      try {
        if (await _requestCloseWindow(node)) return;
      } catch (err) {
        console.warn(`[Xpra] Could not close "${nodeLabel(node)}" for ${node.username}: ${(err as Error).message}`);
        socket.emit('error', { message: `Could not close ${nodeLabel(node)}. Please try again.` });
        return;
      }

      // Must run BEFORE the SSH session is terminated: `xpra stop` uses the
      // user's live SSH connection.
      await _beforeTerminalCloses(ns, node);

      const closed = await _collectSubtree(data.nodeId);
      await _terminateNodeAndChildren(data.nodeId);
      await deleteNode(data.nodeId);

      await broadcastTree(ns, node.username);
      forceCloseNodes(closed);
    });

    // ── admin_terminate ─────────────────────────────────────────────────────
    socket.on('admin_terminate', async (data: {
      userId: string;
      nodeId?: string;
      force: boolean;
    }) => {
      if (auth.role !== 'admin') return;

      const targetUsername = data.userId;

      if (data.nodeId) {
        const node = await getNode(data.nodeId);
        if (!node) return;

        const windowAsked = await _requestCloseWindow(node).catch((err) => {
          console.warn(`[Xpra] Could not close "${nodeLabel(node)}" for ${node.username}: ${(err as Error).message}`);
          return false;
        });
        if (!windowAsked) {
          await _beforeTerminalCloses(ns, node);
          const closed = await _collectSubtree(data.nodeId);
          await _terminateNodeAndChildren(data.nodeId, data.force);
          await deleteNode(data.nodeId);
          await broadcastTree(ns, targetUsername);
          forceCloseNodes(closed);
        }
      } else {
        // Terminate ALL sessions for the user. Stop Xpra first, while the
        // user's SSH connections are still open to run `xpra stop`.
        await _stopPolling(targetUsername);
        await stopXpraSession(targetUsername, getUserSSHClient(targetUsername)).catch(() => {});
        _xpraWindowNodes.delete(targetUsername);

        await terminateAllUserSessions(targetUsername, data.force);
        const nodes = await getUserNodes(targetUsername);
        for (const n of nodes) {
          forceCloseNodes([n.nodeId]);
          await deleteNode(n.nodeId);
        }
        await broadcastFullAdminTree(ns);
      }

      // Notify the affected user (requires acknowledgement on the frontend)
      ns.to(`user:${targetUsername}`).emit('admin_notification', {
        message: 'Your session has been terminated by an administrator.',
      });
    });

    // ── disconnect: tree window closed ──────────────────────────────────────
    // GUI tabs and a terminal tab's Close button also use this namespace, so
    // only a socket that identifies itself as the tree window counts.
    socket.on('disconnect', (reason) => {
      if (auth.role === 'admin') return;
      if (!deviceId || !isTreeWindow) return;
      // The page went silent (e.g. the computer is asleep); it did not close.
      if (reason === 'ping timeout') return;

      setTimeout(() => {
        if (ns.adapter.rooms.has(`tree:${deviceId}`)) return;
        // Broadcast force_close_tabs to this device across ALL namespaces.
        const payload = { deviceId };
        ns.to(`device:${deviceId}`).emit('force_close_tabs', payload);
        terminalNs.to(`device:${deviceId}`).emit('force_close_tabs', payload);
        // SSH sessions remain alive — they are NOT terminated on tree close
      }, TREE_WINDOW_GRACE_MS);
    });
  });
}

// ── Helper: shared-Xpra bookkeeping when a terminal closes ──────────────────

/**
 * Called before a node is closed. If it is a top-level terminal:
 *   - and it is the user's last terminal with a live SSH session, stop the
 *     user's Xpra server and window polling;
 *   - otherwise keep Xpra running, and if GUI windows were attached under
 *     this terminal, move them to one of the remaining terminals.
 * Non-terminal nodes are ignored.
 *
 * @param client  SSH connection to stop Xpra through. Defaults to any live one
 *                of the user. Pass null if the connection was lost: Xpra is
 *                then left running for the user's next terminal.
 */
async function _beforeTerminalCloses(
  ns: Namespace,
  node: SessionNode,
  client: ReturnType<typeof getUserSSHClient> | null = getUserSSHClient(node.username),
): Promise<void> {
  if (node.type !== 'terminal' || node.parentId !== null) return;
  const username = node.username;

  const others = (await getUserNodes(username)).filter(
    (n) =>
      n.type === 'terminal' &&
      n.parentId === null &&
      n.nodeId !== node.nodeId &&
      hasSession(n.nodeId),
  );

  if (others.length === 0) {
    await _stopPolling(username);
    if (client === null) {
      detachXpraSession(username);
    } else {
      await stopXpraSession(username, client).catch(() => {});
    }
    _xpraWindowNodes.delete(username);
    return;
  }

  const xpra = getXpraSession(username);
  if (xpra && xpra.nodeId === node.nodeId) {
    const heir = others[0].nodeId;
    await _stopPolling(username);
    // The window nodes under the closing terminal are deleted with it; the
    // poller re-adds the still-open windows under the new parent.
    _xpraWindowNodes.delete(username);
    await reassignXpraParent(username, heir);
    _startPolling(ns, username, heir);
    console.log(`[Xpra] Moved GUI windows for ${username} from ${node.nodeId} to ${heir}`);
  }
}

// ── Helper: close a GUI window ────────────────────────────────────────────────

/**
 * If the node is a GUI window, asks its application to close it. The node is
 * removed by the poller once the window is really gone, because the
 * application may first ask the user to save.
 * Returns false if the node is not an open window, and must be deleted instead.
 * Throws if the request failed.
 */
async function _requestCloseWindow(node: SessionNode): Promise<boolean> {
  if (node.type !== 'xpra') return false;
  const entry = [...(_xpraWindowNodes.get(node.username) ?? [])]
    .find(([, nodeId]) => nodeId === node.nodeId);
  const client = getUserSSHClient(node.username);
  if (!entry || !client) return false;
  await requestCloseXpraWindow(node.username, entry[0], client);
  return true;
}

// ── Helper: a node's ID plus all descendant IDs ───────────────────────────────

async function _collectSubtree(nodeId: string): Promise<string[]> {
  const ids = [nodeId];
  for (const child of await getChildNodes(nodeId)) {
    ids.push(...(await _collectSubtree(child.nodeId)));
  }
  return ids;
}

// ── Helper: recursively terminate SSH sessions for a node and its children ───

async function _terminateNodeAndChildren(
  nodeId: string,
  force: boolean = false,
): Promise<void> {
  const node = await getNode(nodeId);
  if (!node) return;

  const children = await getChildNodes(nodeId);
  for (const child of children) {
    await _terminateNodeAndChildren(child.nodeId, force);
  }

  if (hasSession(nodeId)) {
    await terminateSession(nodeId, force);
  }
}
