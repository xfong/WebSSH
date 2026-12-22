import Redis from 'ioredis';
import { randomUUID } from 'crypto';

export type NodeType = 'terminal' | 'xpra';

export interface SessionNode {
  nodeId: string;
  parentId: string | null;   // null = direct child of username
  username: string;
  type: NodeType;
  seq?: number;              // short number shown before the name ("3: xclock")
  name: string;              // display name after the number (user-renameable)
  createdAt: number;         // Unix ms
  xpraPort?: number;         // assigned Xpra port for GUI windows
  wid?: number;              // Xpra window ID, for GUI windows
}

const redis = new Redis({
  host: process.env.REDIS_HOST || 'redis',
  port: parseInt(process.env.REDIS_PORT || '6379', 10),
});

// ── Key helpers ───────────────────────────────────────────────────────────────
const nodeKey = (nodeId: string) => `node:${nodeId}`;
const userNodesKey = (username: string) => `user:${username}:nodes`;
const allUsersKey = () => 'users:active';
// Last number handed out to the user's terminals and windows.
const seqKey = (username: string) => `user:${username}:seq`;
// Number and name of each open GUI window, by Xpra window ID. Kept apart from
// the nodes so a window keeps both when it is added to the tree again, e.g.
// after a backend restart or when it moves to another terminal.
const windowMetaKey = (username: string) => `xpra:winmeta:${username}`;

// ── Names ─────────────────────────────────────────────────────────────────────

export const NAME_MAX_LENGTH = 64;

/**
 * Returns a cleaned-up node name, or null if the value cannot be a name:
 * not text, or empty, or longer than NAME_MAX_LENGTH characters once control
 * characters (line breaks, tabs, ...) are turned into spaces and the ends
 * trimmed.
 */
export function cleanName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
  const length = [...name].length;
  return length >= 1 && length <= NAME_MAX_LENGTH ? name : null;
}

/** A window title as a default name: cleaned, shortened, never empty. */
export function nameFromTitle(title: string): string {
  const name = [...title.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()]
    .slice(0, NAME_MAX_LENGTH).join('').trim();
  return name || 'Window';
}

/** The text shown for a node: "3: xclock". */
export function nodeLabel(node: SessionNode): string {
  return node.seq ? `${node.seq}: ${node.name}` : node.name;
}

/** Hands out the user's next number. Numbers are not reused until the user
 *  has nothing open (see _resetSeqIfIdle). */
export async function nextSeq(username: string): Promise<number> {
  return redis.incr(seqKey(username));
}

export interface WindowMeta { seq: number; name: string }

export async function getWindowMeta(username: string, wid: number): Promise<WindowMeta | null> {
  const raw = await redis.hget(windowMetaKey(username), String(wid));
  return raw ? (JSON.parse(raw) as WindowMeta) : null;
}

export async function setWindowMeta(username: string, wid: number, meta: WindowMeta): Promise<void> {
  await redis.hset(windowMetaKey(username), String(wid), JSON.stringify(meta));
}

export async function deleteWindowMeta(username: string, wid: number): Promise<void> {
  await redis.hdel(windowMetaKey(username), String(wid));
  await _resetSeqIfIdle(username);
}

/** Forgets every window of the user, when their Xpra server is gone. */
export async function clearWindowMeta(username: string): Promise<void> {
  await redis.del(windowMetaKey(username));
  await _resetSeqIfIdle(username);
}

/** Starts numbering from 1 again once the user has no node and no window. */
async function _resetSeqIfIdle(username: string): Promise<void> {
  if (await redis.scard(userNodesKey(username)) > 0) return;
  if (await redis.hlen(windowMetaKey(username)) > 0) return;
  await redis.del(seqKey(username));
}

// ── Node CRUD ─────────────────────────────────────────────────────────────────

export async function createNode(
  username: string,
  type: NodeType,
  parentId: string | null,
  name: string,
  options: { seq?: number; xpraPort?: number; wid?: number } = {},
): Promise<SessionNode> {
  const nodeId = randomUUID();
  const node: SessionNode = {
    nodeId,
    parentId,
    username,
    type,
    seq: options.seq,
    name,
    createdAt: Date.now(),
    xpraPort: options.xpraPort,
    wid: options.wid,
  };

  await redis.set(nodeKey(nodeId), JSON.stringify(node));
  await redis.sadd(userNodesKey(username), nodeId);
  await redis.sadd(allUsersKey(), username);
  return node;
}

export async function getNode(nodeId: string): Promise<SessionNode | null> {
  const raw = await redis.get(nodeKey(nodeId));
  return raw ? (JSON.parse(raw) as SessionNode) : null;
}

export async function renameNode(nodeId: string, newName: string): Promise<void> {
  const node = await getNode(nodeId);
  if (!node) return;
  node.name = newName;
  await redis.set(nodeKey(nodeId), JSON.stringify(node));
  if (node.type === 'xpra' && node.wid !== undefined && node.seq !== undefined) {
    await setWindowMeta(node.username, node.wid, { seq: node.seq, name: newName });
  }
}

export async function deleteNode(nodeId: string): Promise<void> {
  const node = await getNode(nodeId);
  if (!node) return;

  // Recursively delete all children first
  const children = await getChildNodes(nodeId);
  for (const child of children) {
    await deleteNode(child.nodeId);
  }

  await redis.del(nodeKey(nodeId));
  await redis.srem(userNodesKey(node.username), nodeId);

  // If user has no more nodes, remove from active users set
  const remaining = await redis.scard(userNodesKey(node.username));
  if (remaining === 0) {
    await redis.srem(allUsersKey(), node.username);
    await _resetSeqIfIdle(node.username);
  }
}

export async function getUserNodes(username: string): Promise<SessionNode[]> {
  const ids = await redis.smembers(userNodesKey(username));
  const nodes: SessionNode[] = [];
  for (const id of ids) {
    const n = await getNode(id);
    if (n) nodes.push(n);
  }
  return nodes;
}

export async function getChildNodes(parentId: string): Promise<SessionNode[]> {
  const parent = await getNode(parentId);
  if (!parent) return [];
  const allNodes = await getUserNodes(parent.username);
  return allNodes.filter((n) => n.parentId === parentId);
}

export async function getAllActiveUsers(): Promise<string[]> {
  return redis.smembers(allUsersKey());
}

/**
 * Deletes every node. For use at startup only: terminals are SSH connections
 * held by the backend process, so none of them survive a restart.
 * Returns the IDs of the deleted nodes.
 */
export async function deleteAllNodes(): Promise<string[]> {
  const deleted: string[] = [];
  for (const username of await getAllActiveUsers()) {
    const ids = await redis.smembers(userNodesKey(username));
    if (ids.length > 0) await redis.del(...ids.map(nodeKey));
    await redis.del(userNodesKey(username));
    await redis.srem(allUsersKey(), username);
    deleted.push(...ids);
  }
  return deleted;
}

/**
 * Build a nested tree structure for a user's sessions.
 */
export interface TreeNode extends SessionNode {
  children: TreeNode[];
}

export async function buildUserTree(username: string): Promise<TreeNode[]> {
  // In number order (then creation order), so siblings are listed 1, 2, 3...
  const nodes = (await getUserNodes(username)).sort(
    (a, b) => (a.seq ?? 0) - (b.seq ?? 0) || a.createdAt - b.createdAt,
  );
  const map = new Map<string, TreeNode>();

  for (const n of nodes) {
    map.set(n.nodeId, { ...n, children: [] });
  }

  const roots: TreeNode[] = [];
  for (const [, treeNode] of map) {
    if (treeNode.parentId === null) {
      roots.push(treeNode);
    } else {
      const parent = map.get(treeNode.parentId);
      if (parent) {
        parent.children.push(treeNode);
      } else {
        roots.push(treeNode); // orphan — treat as root
      }
    }
  }

  return roots;
}

export { redis };
