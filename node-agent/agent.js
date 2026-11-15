// Kira executor node: runs on the computer Kira controls. It dials OUT to the
// control plane (no inbound port), receives approved tasks and runs each one
// through omp, streaming progress back.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { closeTaskTabs, ensureTaskBrowser } from './browser.js';
import { attendMeeting } from './meeting.js';
import { changesSince, snapshot } from './verify.js';
import { scanRepos } from './projects.js';

const envFile = path.join(path.dirname(fileURLToPath(import.meta.url)), '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const URL_BASE = (process.env.KIRA_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.KIRA_NODE_TOKEN;
const OMP = process.env.KIRA_OMP_BIN || 'omp';
const WORKDIR = path.resolve(process.env.KIRA_WORKDIR || path.join(os.homedir(), 'kira-work'));
const MAX_TIME = process.env.KIRA_TASK_MAX_TIME || '30m';
// Per-task spend ceiling in USD, enforced by omp. Zero or garbage falls back to the default, never to "unlimited".
const MAX_COST = Number(process.env.KIRA_TASK_MAX_COST) > 0 ? Number(process.env.KIRA_TASK_MAX_COST) : 5;
// The safety gate, loaded into every omp run: it blocks irreversible commands before they execute.
const GATE_HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), 'gate-hook.js');
// Built by `npm run build`. With KIRA_MEETING_AVATAR=on, Kira shows her avatar as the camera in meetings she speaks in.
const AVATAR_BUNDLE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'assets', 'avatar-camera.js');
const MEETING_AVATAR = process.env.KIRA_MEETING_AVATAR === 'on';
// Repositories Kira watches, as a path-delimited list. Each is reported to the control plane, and each is checked
// against the agent's report after every task, alongside the work directory.
const REPO_ROOTS = (process.env.KIRA_REPOS || '').split(path.delimiter).filter(Boolean).map((p) => path.resolve(p));
const WATCH = [WORKDIR, ...REPO_ROOTS];

if (!URL_BASE || !TOKEN) {
  console.error('Set KIRA_URL (control plane origin) and KIRA_NODE_TOKEN (from Settings → Computers).');
  process.exit(1);
}
mkdirSync(WORKDIR, { recursive: true });

const BRIEF = [
  'You are running a task on behalf of the computer\'s owner, delegated by their assistant Kira and approved by the owner.',
  'Do exactly the task. Stop before any payment, purchase confirmation, or irreversible deletion not named in the task, and report what is waiting.',
  'For anything on the web, use the browser tool. It drives the owner\'s dedicated task browser: hidden from their screen, and signed in to the accounts they set up for you. Take a screenshot after each meaningful step; the owner watches them live.',
  'If a site needs a sign-in that is not there, do not look for credentials: stop and report that the owner must sign in to the task browser on this computer (in the Kira folder: npm run browser:login).',
  'End with a short plain-text report: what you did, the outcome, anything the owner must do.',
].join(' ');

let socket = null;
let running = null; // { taskId, child }
let backoff = 1000;

/** Sends to the control plane; false when the link is down. */
const send = (msg) => {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(msg));
  return true;
};

// Tells omp to use the task browser instead of a throwaway one.
const browserOverlay = path.join(os.tmpdir(), 'kira-omp-browser.yml');

/** Windows: finds `bin` on PATH, preferring a real .exe over a .cmd shim. */
function resolveWindowsBin(bin) {
  if (/[\\/]/.test(bin) || path.extname(bin)) return bin;
  const found = spawnSync('where.exe', [bin], { encoding: 'utf8' }).stdout?.split(/\r?\n/).filter(Boolean) ?? [];
  return found.find((file) => /\.exe$/i.test(file)) || found[0] || bin;
}

/**
 * Starts omp without handing the arguments to a shell wherever possible.
 * A script (.js) runs under this Node, a binary runs directly. Only a .cmd/.bat
 * shim needs cmd.exe, and there arguments that cmd would reinterpret are refused
 * rather than escaped, since cmd has no reliable escaping.
 */
function spawnOmp(args) {
  const stdio = ['ignore', 'pipe', 'pipe'];
  const options = { cwd: WORKDIR, stdio, windowsHide: true };
  if (/\.m?js$/i.test(OMP)) return spawn(process.execPath, [OMP, ...args], options);
  if (process.platform !== 'win32') return spawn(OMP, args, options);
  const bin = resolveWindowsBin(OMP);
  if (!/\.(cmd|bat)$/i.test(bin)) return spawn(bin, args, options);
  const unsafe = args.find((arg) => /["%\r\n]/.test(arg));
  if (unsafe) throw new Error(`omp is a .cmd shim here and cmd.exe cannot pass this argument safely: ${unsafe.slice(0, 60)}. Point KIRA_OMP_BIN at omp.exe.`);
  const line = [bin, ...args].map((arg) => `"${arg}"`).join(' ');
  return spawn('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...options, windowsVerbatimArguments: true });
}

async function runTask(taskId, instruction) {
  // Claimed before the first await, so a cancel that arrives while the browser starts is honoured.
  running = { taskId, child: null };
  let browserUrl;
  try {
    browserUrl = await ensureTaskBrowser();
  } catch (err) {
    if (running?.taskId !== taskId) return;
    running = null;
    send({ type: 'done', taskId, ok: false, result: err.message });
    return;
  }
  if (running?.taskId !== taskId) return;
  if (browserUrl) writeFileSync(browserOverlay, `browser:\n  cdpUrl: ${browserUrl}\n`);

  const promptFile = path.join(os.tmpdir(), `kira-task-${taskId}.md`);
  // The instruction travels as a file, never through a shell command line.
  writeFileSync(promptFile, instruction);
  const args = [
    '-p', '--mode', 'json', '--no-title', '--auto-approve', '--max-time', MAX_TIME, '--max-cost', String(MAX_COST), '--cwd', WORKDIR,
    '--hook', GATE_HOOK,
    ...(browserUrl ? ['--config', browserOverlay] : []),
    '--append-system-prompt', BRIEF, `@${promptFile}`,
  ];
  // stdin is closed: with an open pipe omp waits on it for more prompt input and never starts.
  const before = snapshot(WATCH);
  let child;
  try {
    child = spawnOmp(args);
  } catch (err) {
    rmSync(promptFile, { force: true });
    if (browserUrl) closeTaskTabs();
    if (running?.taskId === taskId) {
      running = null;
      send({ type: 'done', taskId, ok: false, result: err.message });
    }
    return;
  }
  running.child = child;
  // Keep a Mac from idle-sleeping in the middle of a task (needs no admin rights; ends with the task).
  if (process.platform === 'darwin') spawn('caffeinate', ['-i', '-w', String(child.pid)], { stdio: 'ignore' }).on('error', () => {});

  let report = '';
  let stderr = '';
  createInterface({ input: child.stdout }).on('line', (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
      send({ type: 'output', taskId, text: event.assistantMessageEvent.delta });
    } else if (event.type === 'tool_execution_start') {
      send({ type: 'output', taskId, text: `\n▸ ${event.toolName}${event.intent ? `: ${event.intent}` : ''}\n` });
    } else if (event.type === 'tool_execution_end') {
      // Show the owner what the agent sees: forward the newest screenshot a tool produced.
      const image = event.result?.content?.findLast((part) => part.type === 'image' && typeof part.data === 'string');
      if (image && image.data.length <= 900_000) send({ type: 'screenshot', taskId, mime: image.mimeType, data: image.data });
    } else if (event.type === 'agent_end') {
      const last = event.messages?.findLast((m) => m.role === 'assistant');
      report = (last?.content || []).filter((part) => part.type === 'text').map((part) => part.text).join('\n').trim();
    }
  });
  child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-2000)));

  const finish = (ok, result) => {
    if (running?.taskId !== taskId) return;
    running = null;
    send({ type: 'done', taskId, ok, result });
    console.log(`task ${taskId} ${ok ? 'done' : 'failed'}`);
  };
  child.on('error', (err) => finish(false, `Could not start omp (${OMP}): ${err.message}`));
  child.on('close', (code) => {
    rmSync(promptFile, { force: true });
    if (browserUrl) closeTaskTabs();
    const verified = changesSince(before, snapshot(WATCH));
    const withVerified = (text) => (verified ? `${text}\n\n${verified}` : text);
    if (code === 0 && report) finish(true, withVerified(report));
    else finish(false, withVerified(report || stderr.trim() || `omp exited with code ${code}`));
  });
}

// A meeting asks the control plane for a voice session each time Kira is addressed.
let voiceReply = null;
function requestVoiceSession(taskId) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ error: 'the control plane did not answer' }), 15_000);
    voiceReply = (reply) => {
      clearTimeout(timer);
      resolve(reply);
    };
    if (!send({ type: 'voice_session', taskId })) voiceReply({ error: 'not connected to the control plane' });
  });
}

/**
 * Sits in a video meeting and streams what is said; no omp involved. `mode`:
 * 'listen_only' never speaks, 'assistant' answers when named, 'stand_in' converses throughout.
 */
async function runMeeting(taskId, link, mode, admitGuests) {
  const abort = new AbortController();
  running = { taskId, child: null, abort };
  const finish = (ok, result) => {
    if (running?.taskId === taskId) running = null;
    send({ type: 'done', taskId, ok, result });
    console.log(`meeting ${taskId} ${ok ? 'done' : 'failed'}`);
  };
  // Keep a Mac awake for the length of the call (ends when this agent does, or below).
  const awake = process.platform === 'darwin' ? spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' }).on('error', () => {}) : null;
  try {
    const browserUrl = await ensureTaskBrowser();
    if (!browserUrl) throw new Error('This computer has no Chrome for the task browser, so it cannot join meetings.');
    let avatarScript;
    if (MEETING_AVATAR && mode !== 'listen_only') {
      try {
        avatarScript = readFileSync(AVATAR_BUNDLE, 'utf8');
      } catch {
        send({ type: 'output', taskId, text: '▸ KIRA_MEETING_AVATAR is on but node-agent/assets/avatar-camera.js is missing (run `npm run build`). Joining with the camera off.\n' });
      }
    }
    const outcome = await attendMeeting({
      link,
      browserUrl,
      avatarScript,
      signal: abort.signal,
      say: (text) => send({ type: 'output', taskId, text: `▸ ${text}\n` }),
      line: (text) => send({ type: 'output', taskId, text: `${text}\n` }),
      screenshot: (data) => send({ type: 'screenshot', taskId, mime: 'image/jpeg', data }),
      voiceSession: mode === 'listen_only' ? undefined : () => requestVoiceSession(taskId),
      continuous: mode === 'stand_in',
      admitGuests,
    });
    finish(true, `Attended for ${outcome.minutes} minute(s) and left because ${outcome.ended}. ${outcome.lines} line(s) of speech were captured.`);
  } catch (err) {
    finish(false, err.message);
  } finally {
    awake?.kill();
  }
}

function stopRunning() {
  if (!running) return;
  const { child, abort } = running;
  running = null;
  abort?.abort(); // a meeting: leave the call
  if (!child) return; // an omp task still starting; runTask sees the cancel and stops
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']);
  else child.kill('SIGTERM');
}

let projectTimer = null;

/** Tells the control plane what state the watched repositories are in. */
function reportProjects() {
  if (!REPO_ROOTS.length) return;
  try {
    send({ type: 'projects', repos: scanRepos(REPO_ROOTS) });
  } catch (err) {
    console.error(`could not scan repositories: ${err.message}`);
  }
}

function connect() {
  const ws = new WebSocket(`${URL_BASE.replace(/^http/, 'ws')}/node`, {
    // Tells Kira what this machine is, so she can pick the right computer for a task.
    headers: { Authorization: `Bearer ${TOKEN}`, 'X-Kira-Platform': process.platform, 'X-Kira-Host': os.hostname() },
  });
  socket = ws;
  let alive;

  ws.on('open', () => {
    backoff = 1000;
    console.log(`connected to ${URL_BASE}`);
    // The hub pings every 30s; silence for 75s means the link is dead.
    const beat = () => {
      clearTimeout(alive);
      alive = setTimeout(() => ws.terminate(), 75_000);
    };
    beat();
    ws.on('ping', beat);
    reportProjects();
    clearInterval(projectTimer);
    projectTimer = setInterval(reportProjects, 15 * 60_000);
    projectTimer.unref();
  });

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'run') {
      console.log(`task ${msg.taskId} started`);
      runTask(msg.taskId, msg.instruction);
    } else if (msg.type === 'meeting') {
      console.log(`meeting ${msg.taskId} started`);
      runMeeting(msg.taskId, msg.link, msg.mode, msg.admitGuests);
    } else if (msg.type === 'voice_session') {
      voiceReply?.(msg);
    } else if (msg.type === 'cancel' && running?.taskId === msg.taskId) {
      console.log(`task ${msg.taskId} cancelled`);
      stopRunning();
    }
  });

  ws.on('unexpected-response', (_req, res) => {
    if (res.statusCode === 401) {
      console.error('Node token rejected (revoked or wrong). Create a new one in Settings → Computers.');
      process.exit(1);
    }
    ws.terminate();
  });
  ws.on('error', (err) => console.error(`connection error: ${err.message}`));
  ws.on('close', () => {
    clearTimeout(alive);
    clearInterval(projectTimer);
    // The hub has already failed this task on disconnect; do not keep acting unobserved.
    stopRunning();
    console.log(`disconnected; retrying in ${Math.round(backoff / 1000)}s`);
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 30_000);
  });
}

connect();
