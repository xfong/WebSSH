import crypto from 'crypto';
import { redis } from '../session/store';

/**
 * SSH host key verification for every connection the backend makes to the
 * SSH host (terminal shells and Xpra commands).
 *
 * SSH_HOST_KEY_FINGERPRINTS: comma-separated SHA256 fingerprints in the form
 * printed by `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`
 * (e.g. "SHA256:abc..."). setup.sh fills this in from the host's own keys
 * when SSH_HOST is the Docker host.
 *
 * If it is empty, the first key seen for SSH_HOST:SSH_PORT is remembered in
 * Redis (trust on first use) and any later different key is rejected. To
 * accept a legitimately changed host key, set the fingerprint explicitly or
 * delete the Redis key ssh:hostkey:<host>:<port>.
 */

const PINNED = new Set(
  (process.env.SSH_HOST_KEY_FINGERPRINTS || '')
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f.length > 0)
    .map((f) => (f.startsWith('SHA256:') ? f : `SHA256:${f}`).replace(/=+$/, '')),
);

/** OpenSSH-style SHA256 fingerprint of a raw public key blob. */
export function fingerprint(key: Buffer): string {
  return 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
}

const tofuKey = (host: string, port: number) => `ssh:hostkey:${host}:${port}`;

/**
 * Returns an ssh2 `hostVerifier` for the given host. ssh2 calls it with the
 * raw host key and a callback taking true (accept) or false (reject).
 */
export function makeHostVerifier(host: string, port: number) {
  return (key: Buffer, verify: (ok: boolean) => void): void => {
    const fp = fingerprint(key);

    if (PINNED.size > 0) {
      const ok = PINNED.has(fp);
      if (!ok) {
        console.error(
          `[SSH] Host key for ${host}:${port} (${fp}) is not in SSH_HOST_KEY_FINGERPRINTS. ` +
          'Connection refused.',
        );
      }
      verify(ok);
      return;
    }

    // Trust on first use. SET NX makes the first writer win if two
    // connections race.
    const k = tofuKey(host, port);
    redis.set(k, fp, 'NX')
      .then(async (set) => {
        if (set === 'OK') {
          console.warn(
            `[SSH] Trusting host key ${fp} for ${host}:${port} on first use. ` +
            'Set SSH_HOST_KEY_FINGERPRINTS to pin it explicitly.',
          );
          return verify(true);
        }
        const known = await redis.get(k);
        if (known === fp) return verify(true);
        console.error(
          `[SSH] Host key for ${host}:${port} changed: expected ${known}, got ${fp}. ` +
          `Connection refused. If the change is legitimate, delete Redis key ${k} ` +
          'or set SSH_HOST_KEY_FINGERPRINTS.',
        );
        verify(false);
      })
      .catch((err) => {
        console.error(`[SSH] Cannot check host key for ${host}:${port}: ${(err as Error).message}`);
        verify(false);
      });
  };
}
