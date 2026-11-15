import { WebSocketServer } from 'ws';
import { authenticateNode } from './auth.js';
import { randomId } from './crypto.js';
import { audit, db, now } from './db.js';
import { notify, publish } from './events.js';
import { postStatus } from './thread.js';
import { ingestProjects, journalAdd } from './knowledge.js';

const OUTPUT_CAP = 200_000;

const wss = new WebSocketServer({ noServer: true, maxPayload: 1_000_000 });
/** nodeId -> { ws, name, taskId } ; a desktop runs one task at a time. */
const online = new Map();

const OS_NAMES = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };

/** Every linked computer, with what it is and whether it can take work right now. */
export function listComputers() {
  return db
    .prepare('SELECT id, name, platform, host, created_at, last_seen FROM nodes WHERE revoked_at IS NULL ORDER BY created_at')
    .all()
    .map((node) => ({ ...node, os: OS_NAMES[node.platform] ?? null, online: online.has(node.id), busy: Boolean(online.get(node.id)?.taskId) }));
}

/** Finds a linked computer by the name the owner gave it. Throws with the valid names otherwise. */
export function resolveComputer(name) {
  const computers = listComputers();
  const wanted = String(name).trim().toLowerCase();
  const match = computers.find((c) => c.name.toLowerCase() === wanted) ?? computers.find((c) => c.name.toLowerCase().includes(wanted));
  if (!match) throw new Error(`No computer named "${name}". Linked computers: ${computers.map((c) => c.name).join(', ') || 'none'}`);
  return match;
}

/** Called once at server start: a restart loses the sockets that were streaming these. */
export function failInterruptedTasks() {
  db.prepare("UPDATE tasks SET status = 'failed', result = 'Control plane restarted mid-task', finished_at = ? WHERE status = 'running'").run(now());
}

const taskRow = (id) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
const nodeName = db.prepare('SELECT name FROM nodes WHERE id = ?');

// One screenshot per task: the latest view of what the agent is looking at.
const SHOT_TYPES = new Set(['image/webp', 'image/png', 'image/jpeg']);
const shotTime = db.prepare('SELECT at FROM task_shots WHERE task_id = ?');
const saveShot = db.prepare(
  'INSERT INTO task_shots (task_id, mime, data, at) VALUES (?, ?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET mime = excluded.mime, data = excluded.data, at = excluded.at',
);
export const getTaskScreenshot = (taskId) => db.prepare('SELECT mime, data FROM task_shots WHERE task_id = ?').get(taskId) ?? null;
const publicTask = (t) => ({
  ...t,
  output: undefined,
  outputTail: t.output.slice(-4000),
  // Where it ran, or where it is waiting to run.
  computer: nodeName.get(t.node_id ?? t.target_node)?.name ?? null,
  // When the latest screenshot arrived; the image itself is served separately.
  shotAt: shotTime.get(t.id)?.at ?? null,
});

export const getTask = (id) => {
  const task = taskRow(id);
  return task ? publicTask(task) : null;
};
export const listTasks = (limit = 30) =>
  db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?').all(limit).map(publicTask);
export const onlineNodeIds = () => [...online.keys()];

// Set by the brain and the voice module at startup (they depend on this module, not the reverse).
// Turns a finished meeting's transcript into the note posted to the owner.
let meetingReporter = null;
export const setMeetingReporter = (reporter) => (meetingReporter = reporter);
// Grants a voice session for a meeting in progress: (task) => { signedUrl, context }.
let meetingVoice = null;
export const setMeetingVoice = (grant) => (meetingVoice = grant);

/**
 * `targetNodeId` pins the task to one computer; null lets any idle computer take it.
 * `meeting` ({ link, mode, brief, shareProfile, admitGuests }) makes it a meeting to attend instead of an instruction for omp.
 */
export function createTask(instruction, { approvalId = null, targetNodeId = null, meeting = null } = {}) {
  const id = randomId();
  db.prepare(
    "INSERT INTO tasks (id, instruction, status, approval_id, target_node, meeting_link, meeting_mode, meeting_brief, meeting_profile, meeting_admit, created_at) VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(id, instruction, approvalId, targetNodeId, meeting?.link ?? null, meeting?.mode ?? null, meeting?.brief ?? null, meeting?.shareProfile ? 1 : 0, meeting?.admitGuests ? 1 : 0, now());
  audit('kira', 'task_created', { id, approvalId, targetNodeId, meeting: Boolean(meeting) });
  publish('task', getTask(id));
  dispatch();
  return getTask(id);
}

function dispatch() {
  const queued = db.prepare("SELECT id, instruction, target_node, meeting_link, meeting_mode, meeting_admit FROM tasks WHERE status = 'queued' ORDER BY created_at").all();
  for (const task of queued) {
    // A task pinned to a busy or offline computer waits without holding up the rest.
    const idle = [...online.entries()].find(([nodeId, conn]) => !conn.taskId && (!task.target_node || task.target_node === nodeId));
    if (!idle) continue;
    const [nodeId, conn] = idle;
    conn.taskId = task.id;
    db.prepare("UPDATE tasks SET status = 'running', node_id = ?, started_at = ? WHERE id = ?").run(nodeId, now(), task.id);
    const order = task.meeting_link
      ? { type: 'meeting', link: task.meeting_link, mode: task.meeting_mode, admitGuests: Boolean(task.meeting_admit) }
      : { type: 'run', instruction: task.instruction };
    conn.ws.send(JSON.stringify({ ...order, taskId: task.id }));
    publish('task', getTask(task.id));
  }
}

function finish(id, status, result) {
  const done = db
    .prepare("UPDATE tasks SET status = ?, result = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'running')")
    .run(status, String(result || '').slice(0, 8000), now(), id);
  if (!done.changes) return;
  for (const conn of online.values()) if (conn.taskId === id) conn.taskId = null;
  audit('kira', 'task_finished', { id, status });
  const task = getTask(id);
  publish('task', task);
  // Finished work is findable later with recall ("what happened with the invoices?").
  if (status !== 'cancelled' && !task.meeting_link) {
    journalAdd({
      kind: 'task',
      title: `Computer task ${status === 'done' ? 'finished' : 'failed'}: ${task.instruction.split('\n')[0]}`,
      body: task.result || '',
      importance: status === 'failed' ? 6 : 5,
      source: 'kira',
    });
  }
  // Spoken lines look like "[14:05] Anna: …"; progress lines start with "▸".
  const transcript = task.meeting_link ? taskRow(id).output.split('\n').filter((l) => /^\[\d\d:\d\d\] /.test(l)).join('\n') : '';
  if (transcript) {
    // Notes are owed for whatever was heard, however the meeting ended (including "leave now").
    reportMeeting(task, transcript);
  } else if (status !== 'cancelled') {
    notify({
      title: status === 'done' ? 'Task finished' : 'Task failed',
      body: (task.result || task.instruction).slice(0, 160),
      tag: `task-${id}`,
      view: 'tasks',
    });
    // Tell the owner in the conversation too, so they never have to ask how it went.
    postStatus(`Task ${status === 'done' ? 'finished' : 'failed'} on ${task.computer || 'the computer'}:\n\n${(task.result || 'No report was returned.').slice(0, 2000)}`);
  }
  dispatch();
}

async function reportMeeting(task, transcript) {
  let notes;
  try {
    notes = await meetingReporter(task, transcript);
  } catch (err) {
    console.error('meeting notes failed:', err.message);
    notes = `I could not write up the notes (${err.message}). The full transcript is on the task in the Tasks tab.`;
  }
  if (!notes.startsWith('I could not write up')) journalAdd({ kind: 'note', title: `Meeting notes: ${task.instruction.split('\n')[0]}`, body: notes, importance: 7, source: 'kira' });
  postStatus(`Meeting notes: ${task.instruction.split('\n')[0]}\n${task.result || ''}\n\n${notes}`);
  notify({ title: 'Meeting notes are ready', body: notes.slice(0, 160), tag: `task-${task.id}`, view: 'chat' });
}

export function cancelTask(id, actor) {
  const task = taskRow(id);
  if (!task || !['queued', 'running'].includes(task.status)) return false;
  if (task.status === 'running') online.get(task.node_id)?.ws.send(JSON.stringify({ type: 'cancel', taskId: id }));
  audit(actor, 'task_cancelled', { id });
  finish(id, 'cancelled', 'Cancelled by owner');
  return true;
}

export function cancelAllTasks(actor) {
  const open = db.prepare("SELECT id FROM tasks WHERE status IN ('queued', 'running')").all();
  for (const { id } of open) cancelTask(id, actor);
  return open.length;
}

function onNodeMessage(node, raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  const conn = online.get(node.id);
  // A computer reports on its repositories whenever it likes, outside any task.
  if (conn && msg.type === 'projects') {
    try {
      ingestProjects(node.id, msg.repos);
    } catch (err) {
      console.error('project report ignored:', err.message);
    }
    return;
  }
  // A node may only report on the task this hub handed it.
  if (!conn || !msg.taskId || msg.taskId !== conn.taskId) return;
  if (msg.type === 'output' && typeof msg.text === 'string') {
    const output = (taskRow(msg.taskId).output + msg.text).slice(-OUTPUT_CAP);
    db.prepare('UPDATE tasks SET output = ? WHERE id = ?').run(output, msg.taskId);
    publish('task_output', { id: msg.taskId, text: msg.text });
  } else if (msg.type === 'screenshot' && SHOT_TYPES.has(msg.mime) && typeof msg.data === 'string') {
    const at = now();
    saveShot.run(msg.taskId, msg.mime, Buffer.from(msg.data, 'base64'), at);
    publish('task_shot', { id: msg.taskId, at });
  } else if (msg.type === 'voice_session') {
    // Someone in the meeting addressed Kira; let that computer open a voice session for this call.
    const task = taskRow(msg.taskId);
    Promise.resolve()
      .then(() => {
        if (task.meeting_mode === 'listen_only') throw new Error('this meeting is listen-only');
        return meetingVoice(task);
      })
      .catch((err) => ({ error: err.message }))
      .then((grant) => conn.ws.send(JSON.stringify({ type: 'voice_session', taskId: msg.taskId, ...grant })));
  } else if (msg.type === 'done') {
    finish(msg.taskId, msg.ok ? 'done' : 'failed', msg.result);
  }
}

export function handleNodeUpgrade(req, socket, head) {
  const token = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
  const node = authenticateNode(token);
  if (!node) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    online.get(node.id)?.ws.terminate();
    const conn = { ws, name: node.name, taskId: null, alive: true };
    online.set(node.id, conn);
    db.prepare('UPDATE nodes SET last_seen = ?, platform = ?, host = ? WHERE id = ?').run(
      now(),
      String(req.headers['x-kira-platform'] || '').slice(0, 20) || null,
      String(req.headers['x-kira-host'] || '').slice(0, 80) || null,
      node.id,
    );
    publish('nodes', { online: onlineNodeIds() });

    ws.on('pong', () => (conn.alive = true));
    ws.on('message', (raw) => onNodeMessage(node, raw.toString()));
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      if (online.get(node.id) !== conn) return;
      online.delete(node.id);
      db.prepare('UPDATE nodes SET last_seen = ? WHERE id = ?').run(now(), node.id);
      if (conn.taskId) finish(conn.taskId, 'failed', `Node "${node.name}" disconnected mid-task`);
      publish('nodes', { online: onlineNodeIds() });
    });
    dispatch();
  });
}

export function disconnectNode(id) {
  online.get(id)?.ws.terminate();
}

// Half-open TCP connections never fire 'close' on their own.
setInterval(() => {
  for (const conn of online.values()) {
    if (!conn.alive) conn.ws.terminate();
    conn.alive = false;
    conn.ws.ping();
  }
}, 30_000).unref();
