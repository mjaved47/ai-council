// Only the person who started AI Council may use it. The page can run commands,
// and on a shared computer other accounts can also reach a local address.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const COOKIE = 'ai_council_key';
const newKey = () => randomBytes(24).toString('hex');
const same = (a, b) => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function createAccess(dataDir) {
  const file = path.join(dataDir, 'key');
  let key = (await fs.readFile(file, 'utf8').catch(() => '')).trim();
  if (!/^[0-9a-f]{48}$/.test(key)) {
    key = newKey();
    await fs.writeFile(file, key, { mode: 0o600 });
  }
  let once = null;

  return {
    key,
    /** A key that works one time, for opening the browser: other accounts may see a program's arguments. */
    oneTimeKey() { once = newKey(); return once; },
    /** The cookie to set when a link holds a valid key, otherwise null. */
    redeem(given) {
      const valid = same(given, key) || (once !== null && same(given, once));
      if (once !== null && same(given, once)) once = null;
      return valid ? `${COOKIE}=${key}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000` : null;
    },
    allowed(cookies = '') {
      return cookies.split(';').some(c => { const [name, value] = c.trim().split('='); return name === COOKIE && same(value, key); });
    },
  };
}
