import * as webpush from 'web-push';
import { config } from './config.js';
import { seal, unseal } from './crypto.js';
import { db, kvGet, kvSet } from './db.js';
import { startSse } from './http.js';

// --- Live updates to open PWA tabs (SSE) -----------------------------------

const streams = new Set();

export function openEventStream(req, res) {
  startSse(res);
  res.write(': connected\n\n');
  streams.add(res);
  req.on('close', () => streams.delete(res));
}

export function publish(type, data) {
  const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of streams) res.write(frame);
}

// Proxies and mobile radios drop idle connections.
setInterval(() => {
  for (const res of streams) res.write(': ping\n\n');
}, 25_000).unref();

// --- Web push to closed/backgrounded devices -------------------------------

function vapidKeys() {
  const stored = kvGet('vapid');
  if (stored) return JSON.parse(unseal(stored));
  const keys = webpush.generateVAPIDKeys();
  kvSet('vapid', seal(JSON.stringify(keys)));
  return keys;
}

const vapid = vapidKeys();
const subject = config.publicUrl.startsWith('https://') ? config.publicUrl : 'mailto:kira@localhost.invalid';
webpush.setVapidDetails(subject, vapid.publicKey, vapid.privateKey);

export const vapidPublicKey = vapid.publicKey;

export function savePushSubscription(sub, deviceId) {
  db.prepare(
    'INSERT INTO push_subs (endpoint, sub, device_id) VALUES (?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET sub = excluded.sub, device_id = excluded.device_id',
  ).run(sub.endpoint, JSON.stringify(sub), deviceId);
}

/** Notification payload: { title, body, tag, view } where `view` is the PWA tab to open. */
export async function notify(payload) {
  const subs = db.prepare('SELECT endpoint, sub FROM push_subs').all();
  await Promise.all(
    subs.map(async ({ endpoint, sub }) => {
      try {
        await webpush.sendNotification(JSON.parse(sub), JSON.stringify(payload), { TTL: 3600 });
      } catch (err) {
        // 404/410: the browser dropped the subscription for good.
        if (err.statusCode === 404 || err.statusCode === 410) {
          db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(endpoint);
        } else {
          console.error('push failed:', err.statusCode || err.message);
        }
      }
    }),
  );
}
