/**
 * xpra/proxy.ts
 *
 * Connects a browser's Xpra WebSocket to the owner's Xpra server.
 *
 *   browser ⇄ nginx ⇄ this module ⇄ owner's SSH connection ⇄ Unix socket
 *
 * Xpra listens only on a mode-0600 Unix socket in the owner's home directory.
 * The backend reaches it through the owner's own SSH connection (OpenSSH
 * stream-local forwarding), so sshd opens the socket as that user and no
 * other account on the SSH host can connect.
 *
 * Only WebSocket upgrades are handled here. nginx serves the HTML5 client's
 * static files from the root-owned xpra-html5 package, never from the user's
 * Xpra process: a user controls that process, and scripts it served would run
 * with the login of whoever is viewing the session, including an admin.
 */

import http, { IncomingMessage } from 'http';
import { Duplex } from 'stream';
import { getUserSSHClient } from '../session/sshSessionManager';
import { isAllowedOrigin } from '../utils/origin';
import { authorizeXpraRequest } from './access';
import { getXpraSession } from './manager';

/** Time allowed to reach Xpra and complete the WebSocket handshake. */
const CONNECT_TIMEOUT_MS = 10000;

/** Request headers passed on to Xpra. Cookies in particular are not. */
const REQUEST_HEADERS = [
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
];

/** Response headers passed back to the browser. */
const RESPONSE_HEADERS = [
  'sec-websocket-accept',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
];

/** Open browser connections by the login token they were authorised with. */
const openByLogin = new Map<string, Set<Duplex>>();

/** Closes every GUI stream opened with a login token (called on logout). */
export function closeXpraStreams(loginJti: string): void {
  for (const socket of openByLogin.get(loginJti) ?? []) socket.destroy();
}

function refuse(socket: Duplex, status: number): void {
  if (socket.destroyed) return;
  socket.end(
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

/** Opens the owner's Xpra socket through one of their SSH connections. */
function openXpraSocket(owner: string): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const session = getXpraSession(owner);
    const client = getUserSSHClient(owner);
    if (!session?.socketPath || !client) {
      return reject(new Error('no live terminal session to reach Xpra through'));
    }
    client.openssh_forwardOutStreamLocal(session.socketPath, (err, channel) => {
      if (err) return reject(err);
      resolve(channel);
    });
  });
}

/** Handles an HTTP upgrade request for /xpra-proxy/PORT/. */
export async function handleXpraUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): Promise<void> {
  socket.on('error', () => socket.destroy());

  if (!isAllowedOrigin(req)) return refuse(socket, 403);

  let access;
  try {
    access = await authorizeXpraRequest(req.url, req.headers.cookie);
  } catch (err) {
    console.error(`[Xpra] Access check failed: ${(err as Error).message}`);
    return refuse(socket, 500);
  }
  if (!access.ok) return refuse(socket, access.status);
  const { owner, loginJti } = access.claims;

  let channel: Duplex;
  try {
    channel = await openXpraSocket(owner);
  } catch (err) {
    console.warn(
      `[Xpra] Cannot open the GUI stream for ${owner}: ${(err as Error).message}. ` +
      'If this persists, check that sshd allows AllowStreamLocalForwarding.',
    );
    return refuse(socket, 502);
  }
  channel.on('error', () => channel.destroy());
  if (socket.destroyed) {
    channel.destroy();
    return;
  }

  const headers: Record<string, string> = {
    Host: 'localhost',
    Connection: 'Upgrade',
    Upgrade: 'websocket',
  };
  for (const name of REQUEST_HEADERS) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }

  const upstream = http.request({
    path: '/',
    headers,
    createConnection: () => channel as never,
  });
  const fail = () => {
    clearTimeout(timer);
    channel.destroy();
    refuse(socket, 502);
  };
  const timer = setTimeout(fail, CONNECT_TIMEOUT_MS);
  upstream.on('error', fail);
  upstream.on('response', fail); // anything but "101 Switching Protocols"
  upstream.on('upgrade', (res, _channel, upstreamHead) => {
    clearTimeout(timer);
    if (socket.destroyed) {
      channel.destroy();
      return;
    }

    const lines = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade'];
    for (const name of RESPONSE_HEADERS) {
      const value = res.headers[name];
      if (typeof value === 'string') lines.push(`${name}: ${value}`);
    }
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    if (upstreamHead.length > 0) socket.write(upstreamHead);
    if (head.length > 0) channel.write(head);

    const streams = openByLogin.get(loginJti) ?? new Set<Duplex>();
    openByLogin.set(loginJti, streams.add(socket));

    socket.on('close', () => {
      streams.delete(socket);
      if (streams.size === 0) openByLogin.delete(loginJti);
      channel.destroy();
    });
    channel.on('close', () => socket.destroy());
    socket.pipe(channel);
    channel.pipe(socket);
  });
  upstream.end();
}
