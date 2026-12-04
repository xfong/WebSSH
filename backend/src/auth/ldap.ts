import ldap from 'ldapjs';
import fs from 'fs';

// LDAP_HOST may be a comma-separated list of hostnames/IPs.
// Servers are tried in order; the first one that successfully authenticates
// the user wins. Only LDAPS and STARTTLS are attempted by default. Plain
// (unencrypted) LDAP sends the password in clear text and is used only when
// LDAP_ALLOW_PLAINTEXT=true is set explicitly.
// Strip any ldap:// or ldaps:// protocol prefix that may have been included
// in the LDAP_HOST config value (e.g. "ldaps://host.example.com").
// The code constructs the correct URL scheme internally.
const LDAP_HOSTS: string[] = (process.env.LDAP_HOST || '')
  .split(',')
  .map(h => h.trim().replace(/^ldaps?:\/\//i, ''))
  .filter(h => h.length > 0);

const LDAP_USER_DN_TEMPLATE = process.env.LDAP_USER_DN_TEMPLATE!;
const LDAP_CA_CERT_PATH = process.env.LDAP_CA_CERT_PATH;
const LDAP_ALLOW_PLAINTEXT = (process.env.LDAP_ALLOW_PLAINTEXT || '').toLowerCase() === 'true';

/**
 * Escapes a value for use inside an LDAP distinguished name (RFC 4514 §2.4),
 * so a username such as "x,ou=admins" cannot change the structure of the DN
 * built from LDAP_USER_DN_TEMPLATE.
 */
export function escapeDnValue(value: string): string {
  const chars = [...value];
  return chars
    .map((c, i) => {
      if (c === '\0') return '\\00';
      if ('\\,+"<>;='.includes(c)) return '\\' + c;
      // A leading space or '#', and a trailing space, must be escaped.
      if (i === 0 && (c === ' ' || c === '#')) return '\\' + c;
      if (i === chars.length - 1 && c === ' ') return '\\' + c;
      return c;
    })
    .join('');
}

// Load the CA certificate once at startup (if provided).
let caCert: Buffer | undefined;
if (LDAP_CA_CERT_PATH && fs.existsSync(LDAP_CA_CERT_PATH)) {
  const content = fs.readFileSync(LDAP_CA_CERT_PATH);
  if (content.length > 0) caCert = content;
}

/** Time limit for connecting and for each LDAP operation, per attempt. */
const LDAP_TIMEOUT_MS = parseInt(process.env.LDAP_TIMEOUT_MS || '5000', 10);

/**
 * Outcome of one authentication attempt:
 *   ok          — the server accepted the credentials
 *   denied      — the server answered and rejected them (definitive)
 *   unreachable — no usable answer (connect/TLS failure, timeout, ...)
 */
type AttemptResult = 'ok' | 'denied' | 'unreachable';

type Transport = 'ldaps' | 'starttls' | 'plain';

/**
 * LDAP result codes that mean the server looked at the credentials and said
 * no: 49 invalidCredentials, 32 noSuchObject (DN from the template does not
 * exist). Anything else is treated as a transport problem so the next
 * transport or server is tried.
 */
const DENIAL_CODES = new Set([49, 32]);

function isDenial(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'number' && DENIAL_CODES.has(code);
}

function tlsOptions(): Record<string, unknown> {
  return caCert ? { ca: [caCert] } : {};
}

/**
 * Makes one bind attempt against one host over one transport.
 *
 * ldapjs reports connection failures by emitting 'error' on the client and
 * never calling queued callbacks, so this attaches an error listener (an
 * unhandled 'error' event would crash the backend) and an overall timer.
 */
function attemptBind(
  host: string,
  transport: Transport,
  dn: string,
  password: string,
): Promise<AttemptResult> {
  return new Promise((resolve) => {
    const url = transport === 'ldaps' ? `ldaps://${host}:636` : `ldap://${host}:389`;
    let client: ldap.Client;
    try {
      client = ldap.createClient({
        url,
        tlsOptions: transport === 'ldaps' ? tlsOptions() : undefined,
        connectTimeout: LDAP_TIMEOUT_MS,
        timeout: LDAP_TIMEOUT_MS,
      });
    } catch {
      return resolve('unreachable');
    }

    let settled = false;
    const finish = (result: AttemptResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.destroy(); } catch { /* ignore */ }
      resolve(result);
    };

    // Covers connect + STARTTLS + bind; ldapjs's own timeouts do not cover
    // every path (e.g. a refused connection leaves the bind queued).
    const timer = setTimeout(() => finish('unreachable'), LDAP_TIMEOUT_MS * 3);

    client.on('error', () => finish('unreachable'));
    client.on('connectError', () => finish('unreachable'));
    client.on('connectRefused', () => finish('unreachable'));
    client.on('connectTimeout', () => finish('unreachable'));

    const bind = () => {
      client.bind(dn, password, (err) => {
        if (!err) return finish('ok');
        finish(isDenial(err) ? 'denied' : 'unreachable');
      });
    };

    if (transport === 'starttls') {
      client.starttls(tlsOptions(), [], (tlsErr) => {
        if (tlsErr) return finish('unreachable');
        bind();
      });
    } else {
      bind();
    }
  });
}

/**
 * Try to authenticate a user against a single LDAP server.
 * Transports are tried in this order, stopping at the first definite answer
 * (accepted or rejected):
 *   1. LDAPS       — port 636, TLS from the start
 *   2. STARTTLS    — port 389, upgraded to TLS
 *   3. Plain LDAP  — port 389, unencrypted. Only if LDAP_ALLOW_PLAINTEXT=true.
 * Returns 'unreachable' only if no transport produced an answer.
 */
async function tryServer(host: string, dn: string, password: string): Promise<AttemptResult> {
  const transports: Transport[] = ['ldaps', 'starttls'];
  if (LDAP_ALLOW_PLAINTEXT) transports.push('plain');

  for (const transport of transports) {
    const result = await attemptBind(host, transport, dn, password);
    if (result !== 'unreachable') return result;
  }
  return 'unreachable';
}

/**
 * Authenticate a user against the configured LDAP servers.
 * Servers are tried in the order listed in LDAP_HOST. A server that accepts
 * or rejects the credentials ends the search; a server that cannot be
 * reached is skipped and the next one is tried.
 * Returns false if the credentials were rejected or no server was reachable.
 */
export async function authenticateUser(username: string, password: string): Promise<boolean> {
  if (LDAP_HOSTS.length === 0) {
    console.error('LDAP_HOST is not configured. Cannot authenticate user.');
    return false;
  }

  const dn = LDAP_USER_DN_TEMPLATE.replace('{username}', escapeDnValue(username));

  for (const host of LDAP_HOSTS) {
    const result = await tryServer(host, dn, password);
    if (result === 'ok') return true;
    if (result === 'denied') return false;
    console.warn(`LDAP: server ${host} unreachable, trying next server.`);
  }

  console.error('LDAP: no configured server could be reached.');
  return false;
}
