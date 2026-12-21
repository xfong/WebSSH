/**
 * rateLimit.ts — slows down password guessing on the login page.
 *
 * Two limits apply, both counted in Redis so that a restart does not reset them:
 *
 *   - Per account AND address: after LOGIN_MAX_FAILURES failures, each further
 *     attempt must wait: 30 seconds, then twice as long each time, up to
 *     LOGIN_MAX_WAIT_MINUTES. The address is part of the key so that nobody can
 *     lock another person out by failing logins under their name.
 *   - Per address: LOGIN_ADDRESS_MAX_FAILURES failures in 15 minutes, for any
 *     accounts. Stops one password being tried on many accounts.
 *
 * An attempt is counted as failed BEFORE the password is checked, and
 * un-counted if it was not a wrong password. Otherwise many requests sent at
 * once would all be let through before the first failure was counted.
 */

import { Request } from 'express';
import { isIPv6 } from 'net';
import { redis } from '../session/store';

function setting(name: string, fallback: number): number {
  const value = parseInt(process.env[name] ?? '', 10);
  return value > 0 ? value : fallback;
}

const MAX_FAILURES = setting('LOGIN_MAX_FAILURES', 5);
const MAX_WAIT_S = setting('LOGIN_MAX_WAIT_MINUTES', 15) * 60;
const ADDRESS_MAX_FAILURES = setting('LOGIN_ADDRESS_MAX_FAILURES', 30);

const FIRST_WAIT_S = 30;
const ADDRESS_WINDOW_S = 15 * 60;

/** How long failures are remembered. Longer than any wait, so waits keep growing. */
const REMEMBER_S = Math.max(3600, MAX_WAIT_S * 2);

/**
 * KEYS: failure count, wait, address count
 * ARGV: max failures, first wait, longest wait, remember, address max, window
 * Returns the seconds to wait, or 0 if the attempt may go ahead (now counted).
 */
const BEGIN_ATTEMPT = `
  local wait = redis.call('TTL', KEYS[2])
  if wait > 0 then return wait end
  if tonumber(redis.call('GET', KEYS[3]) or '0') >= tonumber(ARGV[5]) then
    return math.max(redis.call('TTL', KEYS[3]), 1)
  end
  local failures = redis.call('INCR', KEYS[1])
  redis.call('EXPIRE', KEYS[1], ARGV[4])
  local over = failures - tonumber(ARGV[1])
  if over >= 0 then
    local seconds = math.min(tonumber(ARGV[2]) * 2 ^ math.min(over, 20), tonumber(ARGV[3]))
    redis.call('SET', KEYS[2], '1', 'EX', string.format('%d', seconds))
  end
  if redis.call('INCR', KEYS[3]) == 1 then redis.call('EXPIRE', KEYS[3], ARGV[6]) end
  return 0
`;

/** Takes one failure off the address count, unless its window has ended. */
const UNCOUNT_ADDRESS = `
  if tonumber(redis.call('GET', KEYS[1]) or '0') > 0 then redis.call('DECR', KEYS[1]) end
`;

/**
 * The client's address as seen by nginx. X-Real-IP is set by nginx on every
 * request; X-Forwarded-For is not used because clients can add to it.
 */
export function clientAddress(req: Request): string {
  const address = (req.header('X-Real-IP') || req.socket.remoteAddress || 'unknown')
    .replace(/^::ffff:/i, '');
  if (!isIPv6(address)) return address;
  // One IPv6 customer usually controls a whole /64 network, so count per /64
  const [left, right = ''] = address.toLowerCase().split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  const groups = address.includes('::')
    ? [...head, ...Array(Math.max(8 - head.length - tail.length, 0)).fill('0'), ...tail]
    : head;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

export interface LoginAttempt {
  /** Seconds to wait before trying again. 0 if the attempt may go ahead. */
  waitSeconds: number;
  /** Call if the password was right: forgets the account's failures. */
  succeeded: () => Promise<void>;
  /** Call if the password could not be checked: the attempt does not count. */
  notChecked: () => Promise<void>;
}

/** Counts a login attempt, or says how long to wait. */
export async function beginLoginAttempt(username: string, address: string): Promise<LoginAttempt> {
  // Some directories ignore case, so "Alice" must not get attempts of its own
  const account = `${address}:${username.trim().toLowerCase().slice(0, 256)}`;
  const failuresKey = `login:failures:${account}`;
  const waitKey = `login:wait:${account}`;
  const addressKey = `login:address:${address}`;

  const waitSeconds = Number(await redis.eval(
    BEGIN_ATTEMPT, 3, failuresKey, waitKey, addressKey,
    MAX_FAILURES, FIRST_WAIT_S, MAX_WAIT_S, REMEMBER_S, ADDRESS_MAX_FAILURES, ADDRESS_WINDOW_S,
  ));

  if (waitSeconds > 0) {
    // JSON.stringify: the name is typed by the client and may contain newlines
    console.warn(
      `[Auth] Refused login for ${JSON.stringify(username.slice(0, 64))} from ${address}: ` +
      `too many failures, ${waitSeconds}s left to wait`,
    );
  }

  return {
    waitSeconds,
    succeeded: async () => {
      await redis.del(failuresKey, waitKey);
      await redis.eval(UNCOUNT_ADDRESS, 1, addressKey);
    },
    notChecked: async () => {
      await redis.del(waitKey);
      await redis.eval(UNCOUNT_ADDRESS, 1, failuresKey);
      await redis.eval(UNCOUNT_ADDRESS, 1, addressKey);
    },
  };
}

/** "45 seconds", "1 minute", "15 minutes" (rounded up). */
export function formatWait(seconds: number): string {
  const [n, unit] = seconds < 60 ? [seconds, 'second'] : [Math.ceil(seconds / 60), 'minute'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}
