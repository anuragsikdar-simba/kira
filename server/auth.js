import { hashToken, pairingCode, randomId, randomToken } from './crypto.js';
import { audit, db, now, transaction } from './db.js';
import { HttpError } from './http.js';

const COOKIE = 'kira_session';
const PAIR_TTL_MS = 10 * 60_000;
const SESSION_MAX_AGE_S = 365 * 24 * 3600;

/** One-time code that links a new device. Shown on the console or an already-paired device. */
export function issuePairCode() {
  const code = pairingCode();
  db.prepare('DELETE FROM pair_codes WHERE expires_at < ? OR used_at IS NOT NULL').run(now());
  db.prepare('INSERT INTO pair_codes (code_hash, expires_at) VALUES (?, ?)').run(hashToken(code), now() + PAIR_TTL_MS);
  return code;
}

// Brakes on guessing pairing codes. Per address, so one guesser cannot lock
// the owner out; and overall, so a spread-out guesser is slowed too.
const PER_ADDRESS = { max: 5, windowMs: 15 * 60_000 };
const OVERALL = { max: 30, windowMs: 60_000 };
const failuresByAddress = new Map();
const allFailures = [];

const recent = (times, windowMs) => {
  const cutoff = now() - windowMs;
  while (times.length && times[0] < cutoff) times.shift();
  return times.length;
};

function recordFailure(address) {
  allFailures.push(now());
  if (!failuresByAddress.has(address)) failuresByAddress.set(address, []);
  failuresByAddress.get(address).push(now());
  for (const [key, times] of failuresByAddress) if (!recent(times, PER_ADDRESS.windowMs)) failuresByAddress.delete(key);
}

/**
 * Exchanges a pairing code for a device session. Returns { device, token },
 * or null for a wrong/expired code; throws 429 once `address` has guessed too often.
 */
export function pairDevice(code, name, address) {
  if (recent(failuresByAddress.get(address) ?? [], PER_ADDRESS.windowMs) >= PER_ADDRESS.max || recent(allFailures, OVERALL.windowMs) >= OVERALL.max) {
    throw new HttpError(429, 'Too many wrong codes. Wait 15 minutes and try again.');
  }
  const normalized = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const result = transaction(() => {
    const claimed = db
      .prepare('UPDATE pair_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?')
      .run(now(), hashToken(normalized), now());
    if (!claimed.changes) return null;
    const token = randomToken();
    const device = { id: randomId(), name: String(name || 'Device').slice(0, 60) };
    db.prepare('INSERT INTO devices (id, name, token_hash, created_at, last_seen) VALUES (?, ?, ?, ?, ?)')
      .run(device.id, device.name, hashToken(token), now(), now());
    return { device, token };
  });
  if (!result) {
    recordFailure(address);
    audit('anonymous', 'pair_failed');
    return null;
  }
  audit(result.device.id, 'device_paired', { name: result.device.name });
  return result;
}

/**
 * `Secure` follows how this request arrived: over the HTTPS tunnel
 * (X-Forwarded-Proto) it is set; from this machine's own browser on loopback
 * it is not, because some browsers drop Secure cookies on http://localhost.
 */
export function sessionCookie(token, req) {
  const attrs = [`${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${token ? SESSION_MAX_AGE_S : 0}`];
  if (req.headers['x-forwarded-proto'] === 'https') attrs.push('Secure');
  return attrs.join('; ');
}

function readCookie(req) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === COOKIE) return rest.join('=');
  }
  return null;
}

const findDevice = db.prepare('SELECT id, name, last_seen FROM devices WHERE token_hash = ? AND revoked_at IS NULL');
const touchDevice = db.prepare('UPDATE devices SET last_seen = ? WHERE id = ?');

export function authenticateDevice(req) {
  const token = readCookie(req);
  if (!token) return null;
  const device = findDevice.get(hashToken(token));
  if (!device) return null;
  if (now() - device.last_seen > 60_000) touchDevice.run(now(), device.id);
  return device;
}

export const activeDeviceCount = () => db.prepare('SELECT COUNT(*) AS n FROM devices WHERE revoked_at IS NULL').get().n;

export const listDevices = () =>
  db.prepare('SELECT id, name, created_at, last_seen FROM devices WHERE revoked_at IS NULL ORDER BY created_at').all();

export function revokeDevice(id, actor) {
  const done = db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now(), id).changes > 0;
  if (done) {
    db.prepare('DELETE FROM push_subs WHERE device_id = ?').run(id);
    audit(actor, 'device_revoked', { id });
  }
  return done;
}

// --- Executor nodes --------------------------------------------------------

export function createNode(name, actor) {
  const clean = String(name || '').trim().slice(0, 60);
  if (!clean) throw new HttpError(400, 'Give the computer a name');
  // Kira addresses computers by name, so names must be unambiguous.
  const taken = db.prepare('SELECT 1 FROM nodes WHERE revoked_at IS NULL AND lower(name) = lower(?)').get(clean);
  if (taken) throw new HttpError(409, `A computer named "${clean}" is already linked`);
  const token = randomToken();
  const node = { id: randomId(), name: clean };
  db.prepare('INSERT INTO nodes (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)').run(node.id, node.name, hashToken(token), now());
  audit(actor, 'node_created', node);
  return { node, token };
}

export function authenticateNode(token) {
  if (!token) return null;
  return db.prepare('SELECT id, name FROM nodes WHERE token_hash = ? AND revoked_at IS NULL').get(hashToken(token)) ?? null;
}

export function revokeNode(id, actor) {
  const done = db.prepare('UPDATE nodes SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now(), id).changes > 0;
  if (done) audit(actor, 'node_revoked', { id });
  return done;
}
