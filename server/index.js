import http from 'node:http';
import path from 'node:path';
import { decideApproval, listApprovals, rejectAllPending } from './approvals.js';
import * as auth from './auth.js';
import { runTurn, writeMeetingNotes } from './brain.js';
import { transcript } from './thread.js';
import { config, llmConfigured, ROOT, voiceConfigured } from './config.js';
import { audit, db } from './db.js';
import { openEventStream, savePushSubscription, vapidPublicKey } from './events.js';
import { completeGoogleAuth, disconnectGoogle, googleAuthUrl, googleStatus } from './google.js';
import { HttpError, readJson, Router, sendJson, serveStatic, startSse } from './http.js';
import { cancelAllTasks, cancelTask, disconnectNode, failInterruptedTasks, getTask, getTaskScreenshot, handleNodeUpgrade, listComputers, listTasks, onlineNodeIds, setMeetingReporter, setMeetingVoice } from './nodes.js';
import { deleteProfile, getProfile } from './profile.js';
import { meetingVoiceSession, voiceSession, voiceToolCall, voiceTranscript } from './voice.js';

const WEB_DIR = path.join(ROOT, 'web', 'public');
const router = new Router();
const ok = (res, body = { ok: true }) => sendJson(res, 200, body);

// --- Session ---------------------------------------------------------------

router.add('GET', '/api/session', ({ req, res }) => {
  const device = auth.authenticateDevice(req);
  ok(res, { device: device && { id: device.id, name: device.name } });
}, 'none');

// Behind the HTTPS proxy the socket peer is the proxy; it reports the real
// client as the last X-Forwarded-For hop (the proxy discards client-sent values).
const clientAddress = (req) => String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket.remoteAddress;

router.add('POST', '/api/pair', ({ req, res, body }) => {
  const paired = auth.pairDevice(body.code, body.name, clientAddress(req));
  if (!paired) throw new HttpError(401, 'That code is wrong or expired');
  res.setHeader('Set-Cookie', auth.sessionCookie(paired.token, req));
  ok(res, { device: paired.device });
}, 'none');

router.add('POST', '/api/logout', ({ req, res, device }) => {
  auth.revokeDevice(device.id, device.id);
  res.setHeader('Set-Cookie', auth.sessionCookie('', req));
  ok(res);
});

router.add('GET', '/api/status', ({ res }) => {
  ok(res, {
    owner: config.ownerName,
    llm: llmConfigured,
    voice: voiceConfigured,
    google: googleStatus(),
    nodesOnline: onlineNodeIds(),
    vapidPublicKey,
  });
});

router.add('GET', '/api/events', ({ req, res }) => openEventStream(req, res));

// --- Conversation ----------------------------------------------------------

router.add('GET', '/api/messages', ({ res, query }) => ok(res, { messages: transcript(Number(query.get('before')) || 0) }));

router.add('POST', '/api/chat', async ({ res, body }) => {
  const text = String(body.text || '').trim().slice(0, 8000);
  if (!text) throw new HttpError(400, 'Empty message');
  startSse(res);
  const send = (event, data) => {
    if (!res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  // Deliberately not aborted when the phone drops the connection: the turn
  // finishes and lands in the transcript.
  try {
    await runTurn(text, { onDelta: (delta) => send('delta', { text: delta }), onTool: (name) => send('tool', { name }) });
    send('done', {});
  } catch (err) {
    console.error('chat turn failed:', err.message);
    send('error', { message: err.message });
  }
  res.end();
});

// Voice: the PWA opens the call with ElevenLabs directly, then relays the
// model's tool calls and the spoken transcript back here.
router.add('GET', '/api/voice/session', async ({ res }) => ok(res, await voiceSession()));
router.add('POST', '/api/voice/tool', async ({ res, body, device }) => ok(res, { result: await voiceToolCall(body.name, body.arguments, device.id) }));
router.add('POST', '/api/voice/transcript', ({ res, body }) => {
  voiceTranscript(body.role, body.text);
  ok(res);
});

// --- Approvals and tasks ---------------------------------------------------

router.add('GET', '/api/approvals', ({ res }) => ok(res, { approvals: listApprovals() }));

for (const [verb, approve] of [['approve', true], ['reject', false]]) {
  router.add('POST', `/api/approvals/:id/${verb}`, async ({ res, params, device }) => {
    const approval = await decideApproval(params.id, approve, device.id);
    if (!approval) throw new HttpError(409, 'Already decided');
    ok(res, { approval });
  });
}

router.add('GET', '/api/tasks', ({ res }) => ok(res, { tasks: listTasks() }));

router.add('GET', '/api/tasks/:id', ({ res, params }) => {
  const task = getTask(params.id);
  if (!task) throw new HttpError(404, 'No such task');
  ok(res, { task });
});

// The latest screenshot of what the agent is looking at for this task.
router.add('GET', '/api/tasks/:id/screenshot', ({ res, params }) => {
  const shot = getTaskScreenshot(params.id);
  if (!shot) throw new HttpError(404, 'No screenshot yet');
  res.writeHead(200, { 'Content-Type': shot.mime, 'Content-Length': shot.data.length, 'Cache-Control': 'no-store' });
  res.end(shot.data);
});

router.add('POST', '/api/tasks/:id/cancel', ({ res, params, device }) => {
  if (!cancelTask(params.id, device.id)) throw new HttpError(409, 'Task is not running');
  ok(res);
});

// Kill switch: nothing queued or pending survives it.
router.add('POST', '/api/stop', async ({ res, device }) => {
  const tasks = cancelAllTasks(device.id);
  const approvals = await rejectAllPending(device.id);
  audit(device.id, 'stop_all', { tasks, approvals });
  ok(res, { tasks, approvals });
});

// --- Devices and nodes -----------------------------------------------------

router.add('GET', '/api/devices', ({ res, device }) => ok(res, { devices: auth.listDevices(), current: device.id }));
router.add('POST', '/api/devices/pair-code', ({ res }) => ok(res, { code: auth.issuePairCode() }));
router.add('DELETE', '/api/devices/:id', ({ res, params, device }) => {
  if (!auth.revokeDevice(params.id, device.id)) throw new HttpError(404, 'No such device');
  ok(res);
});

router.add('GET', '/api/nodes', ({ res }) => ok(res, { nodes: listComputers() }));
router.add('POST', '/api/nodes', ({ res, body, device }) => ok(res, auth.createNode(body.name, device.id)));
router.add('DELETE', '/api/nodes/:id', ({ res, params, device }) => {
  if (!auth.revokeNode(params.id, device.id)) throw new HttpError(404, 'No such node');
  disconnectNode(params.id);
  ok(res);
});

router.add('POST', '/api/push/subscribe', ({ res, body, device }) => {
  if (typeof body?.endpoint !== 'string' || !body.keys) throw new HttpError(400, 'Not a push subscription');
  savePushSubscription(body, device.id);
  ok(res);
});

// --- Google ----------------------------------------------------------------

router.add('GET', '/api/google/connect', ({ res }) => ok(res, { url: googleAuthUrl() }));

// Reached by a cross-site redirect, where the SameSite=Strict session cookie is
// withheld; the single-use `state` issued to a signed-in device is the proof.
router.add('GET', '/api/google/callback', async ({ res, query }) => {
  let outcome = 'connected';
  try {
    if (query.get('error')) throw new Error(query.get('error'));
    await completeGoogleAuth(query.get('code'), query.get('state'));
  } catch (err) {
    console.error('google connect failed:', err.message);
    outcome = 'failed';
  }
  res.writeHead(302, { Location: `/?google=${outcome}#settings` });
  res.end();
}, 'none');

router.add('POST', '/api/google/disconnect', ({ res, device }) => {
  disconnectGoogle(device.id);
  ok(res);
});

// --- Memory and audit ------------------------------------------------------

router.add('GET', '/api/memories', ({ res }) => {
  const profile = getProfile();
  ok(res, {
    memories: db.prepare('SELECT id, text, created_at, source FROM memories ORDER BY id DESC').all(),
    people: db.prepare('SELECT id, name, relationship, notes, last_seen, mentions FROM people ORDER BY last_seen DESC').all(),
    profile: profile && { characters: profile.length },
  });
});
router.add('DELETE', '/api/profile', ({ res, device }) => {
  deleteProfile(device.id);
  ok(res);
});
router.add('DELETE', '/api/memories/:id', ({ res, params, device }) => {
  db.prepare('DELETE FROM memories WHERE id = ?').run(Number(params.id));
  audit(device.id, 'memory_deleted', { id: params.id });
  ok(res);
});
router.add('DELETE', '/api/people/:id', ({ res, params, device }) => {
  db.prepare('DELETE FROM people WHERE id = ?').run(Number(params.id));
  audit(device.id, 'person_deleted', { id: params.id });
  ok(res);
});
router.add('GET', '/api/audit', ({ res }) => ok(res, { entries: db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 200').all() }));

// --- Server ----------------------------------------------------------------

const CSP = [
  "default-src 'self'",
  "script-src 'self' blob:",
  "worker-src 'self' blob:",
  "style-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self' https://*.elevenlabs.io wss://*.elevenlabs.io",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join('; ');

// Writes are accepted from the public origin and from this machine's own
// browser. A loopback origin cannot be a third-party site, so it is not a forgery risk.
const trustedOrigins = new Set([new URL(config.publicUrl).origin, `http://localhost:${config.port}`, `http://127.0.0.1:${config.port}`]);

function authorize(route, req) {
  if (route.auth === 'none') return null;
  const device = auth.authenticateDevice(req);
  if (!device) throw new HttpError(401, 'Not paired');
  return device;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://internal');
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    const hit = router.match(req.method, url.pathname);
    if (!hit) {
      if (req.method === 'GET' && (await serveStatic(WEB_DIR, url.pathname, res))) return;
      throw new HttpError(404, 'Not found');
    }
    // Browsers attach Origin to cross-site writes; a mismatch is a forged request.
    if (req.method !== 'GET' && req.headers.origin && !trustedOrigins.has(req.headers.origin)) {
      throw new HttpError(403, `Origin ${req.headers.origin} is not KIRA_PUBLIC_URL (${config.publicUrl})`);
    }
    const device = authorize(hit.route, req);
    const body = req.method === 'POST' ? await readJson(req) : {};
    await hit.route.handler({ req, res, params: hit.params, query: url.searchParams, body, device });
  } catch (err) {
    if (!err.status) console.error(err);
    if (res.headersSent) res.end();
    else sendJson(res, err.status || 500, { error: err.status ? err.message : 'Internal error' });
  }
});

server.on('upgrade', (req, socket, head) => {
  if (new URL(req.url, 'http://internal').pathname === '/node') handleNodeUpgrade(req, socket, head);
  else socket.destroy();
});

// Loopback by default: the tunnel (Tailscale Funnel / Cloudflare) is the only way in.
const host = process.env.KIRA_HOST || '127.0.0.1';
failInterruptedTasks();
setMeetingReporter(writeMeetingNotes);
setMeetingVoice(meetingVoiceSession);
server.listen(config.port, host, () => {
  console.log(`Kira control plane on http://${host}:${config.port} (public: ${config.publicUrl})`);
  if (!llmConfigured) console.log('  ! No LLM configured yet (KIRA_LLM_* in .env)');
  if (auth.activeDeviceCount() === 0) {
    console.log(`\n  Pair your first device: open ${config.publicUrl} and enter code  ${auth.issuePairCode()}  (valid 10 minutes)\n`);
  }
});
