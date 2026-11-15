const app = document.getElementById('app');

const state = {
  device: null,
  status: null,
  view: 'chat',
  messages: [],
  approvals: [],
  tasks: [],
  settings: { devices: [], current: null, nodes: [], memories: [] },
  busy: false, // a chat turn from this tab is in flight
  activity: '',
  voice: null, // { label, session }
  notice: '', // one-off result shown in Settings (new token, pairing code, errors)
};

const VIEWS = ['chat', 'approvals', 'tasks', 'settings'];
const TOOL_LABELS = {
  gmail_search: 'Searching mail…',
  gmail_read: 'Reading mail…',
  gmail_create_draft: 'Writing a draft…',
  gmail_send: 'Preparing an email for your approval…',
  calendar_list: 'Checking your calendar…',
  calendar_create: 'Preparing an event for your approval…',
  calendar_delete: 'Preparing a calendar change for your approval…',
  computer_task: 'Preparing a computer task for your approval…',
  task_status: 'Checking computer tasks…',
  remember: 'Noting that…',
  forget: 'Forgetting that…',
  gmail_triage: 'Tidying your inbox…',
  calendar_update: 'Preparing a calendar change for your approval…',
  drive_search: 'Searching Drive…',
  drive_read: 'Reading the file…',
  drive_share: 'Preparing a share for your approval…',
  docs_create: 'Creating a document…',
  docs_append: 'Preparing a document edit for your approval…',
  docs_replace: 'Preparing a document edit for your approval…',
  sheets_read: 'Reading the sheet…',
  sheets_create: 'Creating a spreadsheet…',
  sheets_append: 'Preparing new rows for your approval…',
  sheets_write: 'Preparing a sheet change for your approval…',
  slides_create: 'Building a deck…',
  contacts_search: 'Looking up contacts…',
  tasks_list: 'Checking your to-do list…',
  tasks_add: 'Adding to your to-do list…',
  tasks_complete: 'Ticking that off…',
  forms_create: 'Building the form…',
  forms_responses: 'Reading form responses…',
  meeting_attend: 'Preparing to join the meeting for your approval…',
};

// --- helpers ---------------------------------------------------------------

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (value === true) el.setAttribute(key, '');
    else if (value !== false && value != null) el.setAttribute(key, value);
  }
  el.append(...kids.flat().filter((kid) => kid != null && kid !== false));
  return el;
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : method === 'POST' ? '{}' : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/pair') {
    state.device = null;
    render();
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const when = (ms) => new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const upsert = (list, item) => {
  const index = list.findIndex((existing) => existing.id === item.id);
  if (index >= 0) list[index] = item;
  else list.unshift(item);
};
const pendingCount = () => state.approvals.filter((a) => a.status === 'pending').length;

function deviceLabel() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/Mac/.test(ua)) return 'Mac';
  return 'Browser';
}

// --- pairing ---------------------------------------------------------------

function renderPair() {
  const error = h('div', { class: 'error' });
  const code = h('input', { class: 'code', maxlength: '9', autocomplete: 'one-time-code', autocapitalize: 'characters', placeholder: 'CODE', 'aria-label': 'Pairing code' });
  const name = h('input', { value: deviceLabel(), maxlength: '60', 'aria-label': 'Device name' });
  const submit = async (event) => {
    event.preventDefault();
    error.textContent = '';
    try {
      const { device } = await api('/api/pair', { method: 'POST', body: { code: code.value, name: name.value } });
      state.device = device;
      await boot();
    } catch (err) {
      error.textContent = err.message;
    }
  };
  app.replaceChildren(
    h('form', { class: 'pair', onsubmit: submit },
      h('img', { src: '/icon.svg', alt: '' }),
      h('h1', {}, 'Kira'),
      h('p', {}, 'Enter the pairing code from the Kira console, or from Settings on a device you already linked.'),
      code,
      name,
      h('button', { class: 'primary', type: 'submit' }, 'Link this device'),
      error,
    ),
  );
  code.focus();
}

// --- chrome ----------------------------------------------------------------

const els = {};

function renderShell() {
  els.header = h('header');
  els.main = h('main');
  // Tab buttons are built once: live updates must never replace a button mid-tap.
  const labels = { chat: 'Chat', approvals: 'Approvals', tasks: 'Tasks', settings: 'Settings' };
  els.badge = h('span', { class: 'badge', hidden: true });
  els.tabs = VIEWS.map((view) => h('button', { onclick: () => (location.hash = view) }, labels[view], view === 'approvals' && els.badge));
  els.nav = h('nav', {}, els.tabs);
  app.replaceChildren(els.header, els.main, els.nav);
}

function paintHeader() {
  const count = state.status?.nodesOnline.length ?? 0;
  els.header.replaceChildren(
    h('h1', {}, 'Kira'),
    h('span', { class: `dot ${count ? 'on' : 'off'}` }),
    h('span', { class: 'dim' }, count > 1 ? `${count} computers online` : count ? 'Computer online' : 'No computer online'),
    h('button', { class: 'danger', onclick: stopEverything, title: 'Cancel every task and reject every pending approval' }, 'Stop all'),
  );
}

function paintNav() {
  els.tabs.forEach((tab, index) => tab.classList.toggle('active', VIEWS[index] === state.view));
  els.badge.hidden = pendingCount() === 0;
  els.badge.textContent = String(pendingCount());
}

/** Refreshes live data in place; unlike render(), keeps a half-typed chat message. */
function repaint() {
  paintHeader();
  paintNav();
  if (state.view === 'chat') {
    paintLog();
    paintVoice();
  } else {
    paintMain();
  }
}

function paintMain() {
  els.main.className = state.view;
  ({ chat: paintChat, approvals: paintApprovals, tasks: paintTasks, settings: paintSettings })[state.view]();
}

function render() {
  if (!state.device) return renderPair();
  if (!els.header?.isConnected) renderShell();
  paintHeader();
  paintNav();
  paintMain();
}

async function stopEverything() {
  if (!confirm('Cancel every running task and reject every pending approval?')) return;
  await api('/api/stop', { method: 'POST' });
}

// --- chat ------------------------------------------------------------------

const chat = {};

function paintChat() {
  // Built once per visit so typing is never interrupted by live updates.
  chat.log = h('div', { class: 'log' });
  chat.voicebar = h('div');
  chat.input = h('textarea', { rows: '1', placeholder: 'Message Kira', 'aria-label': 'Message' });
  chat.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      sendChat();
    }
  });
  chat.send = h('button', { class: 'primary', onclick: sendChat, 'aria-label': 'Send' }, '↑');
  chat.mic = h('button', { onclick: toggleVoice, 'aria-label': 'Talk to Kira', title: 'Talk to Kira' }, '🎙');
  els.main.replaceChildren(chat.log, chat.voicebar, h('div', { class: 'composer' }, chat.input, chat.mic, chat.send));
  paintLog();
  paintVoice();
}

function bubble(message) {
  const classes = ['msg', message.role, ['voice', 'status'].includes(message.channel) && message.channel, message.failed && 'failed'].filter(Boolean);
  return h('div', { class: classes.join(' ') }, message.text);
}

function paintLog() {
  if (state.view !== 'chat') return;
  const nodes = state.messages.filter((m) => m.text || m.live).map((m) => (m.el = bubble(m)));
  if (!nodes.length) nodes.push(h('div', { class: 'empty' }, `Hi${state.status?.owner && state.status.owner !== 'the owner' ? ` ${state.status.owner}` : ''}. Ask me about your inbox or calendar, or hand me something to do on your computer.`));
  if (state.activity) nodes.push(h('div', { class: 'activity' }, state.activity));
  chat.log.replaceChildren(...nodes);
  chat.log.scrollTop = chat.log.scrollHeight;
  chat.send.disabled = state.busy;
}

async function loadMessages() {
  state.messages = (await api('/api/messages')).messages;
}

async function* sseEvents(res) {
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    let split;
    while ((split = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      const event = /^event: (.+)$/m.exec(frame)?.[1];
      const data = /^data: (.+)$/m.exec(frame)?.[1];
      if (event && data) yield { event, data: JSON.parse(data) };
    }
  }
}

async function sendChat() {
  const text = chat.input.value.trim();
  if (!text || state.busy) return;
  chat.input.value = '';
  state.busy = true;
  const reply = { role: 'assistant', channel: 'chat', text: '', live: true };
  state.messages.push({ role: 'user', channel: 'chat', text }, reply);
  paintLog();
  try {
    const res = await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Request failed (${res.status})`);
    for await (const { event, data } of sseEvents(res)) {
      if (event === 'delta') {
        reply.text += data.text;
        state.activity = '';
      } else if (event === 'tool') {
        state.activity = TOOL_LABELS[data.name] || 'Working…';
      } else if (event === 'error') {
        throw new Error(data.message);
      }
      paintLog();
    }
    // The server's transcript is the truth (ids, voice turns from other devices).
    await loadMessages();
  } catch (err) {
    reply.text = reply.text ? `${reply.text}\n\n(${err.message})` : err.message;
    reply.failed = true;
  } finally {
    state.busy = false;
    state.activity = '';
    paintLog();
  }
}

// --- voice -----------------------------------------------------------------

function paintVoice() {
  if (state.view !== 'chat') return;
  chat.mic.disabled = !state.status?.voice || Boolean(state.voice && !state.voice.session);
  chat.mic.title = state.status?.voice ? 'Talk to Kira' : 'Voice is not configured on the server';
  if (!state.voice) {
    chat.voicebar.replaceChildren();
    return;
  }
  // The avatar element is long-lived: re-attaching it keeps its canvas alive across repaints and tab switches.
  chat.voicebar.replaceChildren(
    ...[state.voice.avatar?.el].filter(Boolean),
    h('div', { class: 'voicebar' },
      h('span', {}, state.voice.label),
      state.voice.session && h('button', { class: 'danger', onclick: () => state.voice.session.endSession() }, 'End'),
    ),
  );
}

async function toggleVoice() {
  if (state.voice) return;
  state.voice = { label: 'Connecting…', session: null, avatar: null };
  paintVoice();
  const call = state.voice;
  const setLabel = (label) => {
    if (state.voice !== call) return;
    call.label = label;
    paintVoice();
  };
  const end = () => {
    if (state.voice !== call) return;
    call.avatar?.dispose();
    state.voice = null;
    paintVoice();
  };
  try {
    const [{ startVoice }, { mountAvatar }, session] = await Promise.all([
      import('./voice.js'),
      import('./avatar.js'),
      api('/api/voice/session'),
    ]);
    try {
      call.avatar = mountAvatar({
        getOutputVolume: () => call.session?.getOutputVolume() ?? 0,
        getInputVolume: () => call.session?.getInputVolume() ?? 0,
      });
    } catch {
      call.avatar = null; // no WebGL: the call still works without a face
    }
    paintVoice();
    call.session = await startVoice({
      session,
      post: (path, body) => api(path, { method: 'POST', body }),
      onStatus: (status) => status === 'connecting' && setLabel('Connecting…'),
      onMode: (mode) => {
        call.avatar?.setMode(mode === 'speaking' ? 'speaking' : 'listening');
        setLabel(mode === 'speaking' ? 'Kira is speaking' : 'Listening…');
      },
      onEnd: end,
      onError: (message) => setLabel(`Voice error: ${message}`),
    });
    call.avatar?.setMode('listening');
    setLabel('Listening…');
  } catch (err) {
    end();
    state.messages.push({ role: 'assistant', channel: 'chat', text: `Could not start voice: ${err.message}`, failed: true });
    paintLog();
  }
}

// --- approvals -------------------------------------------------------------

function paintApprovals() {
  const decide = (id, verb) => async (event) => {
    event.target.closest('.actions').querySelectorAll('button').forEach((button) => (button.disabled = true));
    try {
      upsert(state.approvals, (await api(`/api/approvals/${id}/${verb}`, { method: 'POST' })).approval);
    } catch (err) {
      alert(err.message);
      state.approvals = (await api('/api/approvals')).approvals;
    }
    paintNav();
    paintMain();
  };
  const cards = state.approvals.map((a) =>
    h('div', { class: `card ${a.status === 'pending' ? 'pending' : ''}` },
      h('div', { class: 'row' },
        h('span', { class: `chip ${a.status}` }, a.status),
        h('span', { class: 'dim grow' }, when(a.created_at)),
      ),
      h('pre', {}, a.summary),
      a.status === 'failed' && h('pre', { class: 'out' }, a.result),
      a.status === 'pending' &&
        h('div', { class: 'actions' },
          h('button', { onclick: decide(a.id, 'reject') }, 'Reject'),
          h('button', { class: 'primary', onclick: decide(a.id, 'approve') }, 'Approve'),
        ),
    ),
  );
  els.main.replaceChildren(...(cards.length ? cards : [h('div', { class: 'empty' }, 'Nothing needs your approval. Emails, calendar changes and computer tasks will wait here for your OK.')]));
}

// --- tasks -----------------------------------------------------------------

function paintTasks() {
  const cards = state.tasks.map((t) => {
    const active = t.status === 'queued' || t.status === 'running';
    const out = t.outputTail && h('pre', { class: 'out' }, t.outputTail);
    if (out) queueMicrotask(() => (out.scrollTop = out.scrollHeight));
    return h('div', { class: 'card' },
      h('div', { class: 'row' },
        h('span', { class: `chip ${t.status}` }, t.status),
        h('span', { class: 'dim grow' }, [t.computer, when(t.created_at)].filter(Boolean).join(' · ')),
        active && h('button', { class: 'quiet', onclick: () => api(`/api/tasks/${t.id}/cancel`, { method: 'POST' }).catch((err) => alert(err.message)) }, 'Cancel'),
      ),
      h('pre', {}, t.instruction),
      t.status === 'queued' && h('div', { class: 'dim' }, `Waiting for ${t.computer || 'a computer'} to be online and free.`),
      t.shotAt && h('img', { class: 'shot', src: `/api/tasks/${t.id}/screenshot?t=${t.shotAt}`, alt: 'What Kira is looking at', loading: 'lazy' }),
      active ? out : t.result && h('pre', { class: 'out' }, t.result),
    );
  });
  els.main.replaceChildren(...(cards.length ? cards : [h('div', { class: 'empty' }, 'No computer tasks yet. Ask Kira to do something on your computer and approve it.')]));
}

// --- settings --------------------------------------------------------------

async function loadSettings() {
  const [devices, nodes, memories, status] = await Promise.all([api('/api/devices'), api('/api/nodes'), api('/api/memories'), api('/api/status')]);
  state.settings = { devices: devices.devices, current: devices.current, nodes: nodes.nodes, memories: memories.memories, people: memories.people, profile: memories.profile };
  state.status = status;
}

async function act(fn) {
  try {
    await fn();
    await loadSettings();
  } catch (err) {
    state.notice = err.message;
  }
  render();
}

function urlBase64ToBytes(value) {
  const base64 = (value + '='.repeat((4 - (value.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

async function enablePush() {
  if (!('PushManager' in window) || !('Notification' in window)) {
    throw new Error('This browser cannot receive push here. On iPhone, add Kira to the Home Screen first.');
  }
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications were not allowed.');
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToBytes(state.status.vapidPublicKey),
  });
  await api('/api/push/subscribe', { method: 'POST', body: subscription.toJSON() });
  state.notice = 'Notifications are on for this device.';
}

function statusRow(label, on, detail, action) {
  return h('div', { class: 'card row' },
    h('span', { class: `dot ${on ? 'on' : 'off'}` }),
    h('div', { class: 'grow' }, h('div', {}, label), h('div', { class: 'dim' }, detail)),
    action,
  );
}

function paintSettings() {
  const { status, settings } = state;
  if (!status) return;
  const nodeName = h('input', { placeholder: 'Computer name, e.g. Office laptop', maxlength: '60' });
  const pushOn = 'Notification' in window && Notification.permission === 'granted';

  els.main.replaceChildren(
    state.notice && h('div', { class: 'card pending' }, h('pre', {}, state.notice), h('div', { class: 'actions' }, h('button', { onclick: () => { state.notice = ''; render(); } }, 'Dismiss'))),

    h('h2', {}, 'Connections'),
    statusRow('Brain', status.llm, status.llm ? 'Language model connected' : 'Set KIRA_LLM_* in .env on the server'),
    statusRow('Voice', status.voice, status.voice ? 'ElevenLabs agent ready' : 'Run `npm run voice:setup` on the server'),
    statusRow('Google', Boolean(status.google.email) && !status.google.needsReconnect,
      status.google.needsReconnect
        ? `${status.google.email}: reconnect to give Kira access to all her Google tools`
        : status.google.email || (status.google.configured ? 'Not connected' : 'Set GOOGLE_CLIENT_ID / SECRET in .env on the server'),
      status.google.configured && (status.google.email && !status.google.needsReconnect
        ? h('button', { onclick: () => confirm('Disconnect Google?') && act(() => api('/api/google/disconnect', { method: 'POST' })) }, 'Disconnect')
        : h('button', { class: 'primary', onclick: async () => (location.href = (await api('/api/google/connect')).url) }, status.google.email ? 'Reconnect' : 'Connect')),
    ),
    statusRow('Notifications', pushOn, pushOn ? 'On for this device' : 'Get approvals and results as push notifications',
      h('button', { onclick: () => act(enablePush) }, pushOn ? 'Re-register' : 'Enable'),
    ),

    h('h2', {}, 'Computers'),
    ...settings.nodes.map((node) =>
      statusRow(node.name, status.nodesOnline.includes(node.id),
        [
          node.os,
          node.host,
          status.nodesOnline.includes(node.id) ? 'Online' : node.last_seen ? `Last seen ${when(node.last_seen)}` : 'Never connected',
        ].filter(Boolean).join(' · '),
        h('button', { class: 'quiet', onclick: () => confirm(`Remove ${node.name}? Its token stops working.`) && act(() => api(`/api/nodes/${node.id}`, { method: 'DELETE' })) }, 'Remove'),
      ),
    ),
    h('div', { class: 'inline' },
      nodeName,
      h('button', {
        onclick: () => act(async () => {
          const { token } = await api('/api/nodes', { method: 'POST', body: { name: nodeName.value } });
          state.notice = `Computer token (shown once). On that computer set:\n\nKIRA_URL=${location.origin}\nKIRA_NODE_TOKEN=${token}\n\nthen run: npm run node`;
        }),
      }, 'Add'),
    ),

    h('h2', {}, 'Devices'),
    ...settings.devices.map((device) =>
      h('div', { class: 'card row' },
        h('div', { class: 'grow' }, h('div', {}, device.name + (device.id === settings.current ? ' (this device)' : '')), h('div', { class: 'dim' }, `Last active ${when(device.last_seen)}`)),
        device.id === settings.current
          ? h('button', { class: 'quiet', onclick: () => confirm('Sign out this device?') && act(() => api('/api/logout', { method: 'POST' })) }, 'Sign out')
          : h('button', { class: 'quiet', onclick: () => confirm(`Revoke ${device.name}?`) && act(() => api(`/api/devices/${device.id}`, { method: 'DELETE' })) }, 'Revoke'),
      ),
    ),
    h('button', {
      onclick: () => act(async () => {
        const { code } = await api('/api/devices/pair-code', { method: 'POST' });
        state.notice = `Pairing code: ${code}\n\nOpen ${location.origin} on the new device and enter it within 10 minutes.`;
      }),
    }, 'Link another device'),

    h('h2', {}, 'What Kira remembers'),
    settings.profile &&
      h('div', { class: 'card row' },
        h('div', { class: 'grow' }, h('div', {}, 'Your professional profile'), h('div', { class: 'dim' }, `${settings.profile.characters} characters. Used when she stands in for you in a meeting you approve.`)),
        h('button', { class: 'quiet', onclick: () => confirm('Delete your saved profile?') && act(() => api('/api/profile', { method: 'DELETE' })) }, 'Forget'),
      ),
    ...(settings.memories.length
      ? settings.memories.map((memory) =>
          h('div', { class: 'card row' },
            h('div', { class: 'grow' }, memory.text, memory.source === 'learned' && h('div', { class: 'dim' }, 'Kira picked this up')),
            h('button', { class: 'quiet', onclick: () => act(() => api(`/api/memories/${memory.id}`, { method: 'DELETE' })) }, 'Forget'),
          ),
        )
      : [!settings.profile && !settings.people.length && h('div', { class: 'dim' }, 'Nothing yet. Kira learns from what you tell her, and you can see and delete everything here.')]),

    h('h2', {}, 'People Kira knows'),
    ...(settings.people.length
      ? settings.people.map((person) =>
          h('div', { class: 'card row' },
            h('div', { class: 'grow' }, h('div', {}, person.name, person.relationship && h('span', { class: 'dim' }, ` · ${person.relationship}`)), person.notes && h('div', { class: 'dim' }, person.notes)),
            h('button', { class: 'quiet', onclick: () => confirm(`Forget everything about ${person.name}?`) && act(() => api(`/api/people/${person.id}`, { method: 'DELETE' })) }, 'Forget'),
          ),
        )
      : [h('div', { class: 'dim' }, 'No one yet. People you mention appear here.')]),
  );
}

// --- live updates ----------------------------------------------------------

let source;

function connectEvents() {
  // Re-pairing after a sign-out must not leave the old stream retrying.
  source?.close();
  source = new EventSource('/api/events');
  const on = (type, handler) => source.addEventListener(type, (event) => handler(JSON.parse(event.data)));
  let dropped = false;

  on('message', (message) => {
    // While this tab streams its own turn it already shows these.
    if (state.busy || state.messages.some((m) => m.id === message.id)) return;
    state.messages.push(message);
    paintLog();
  });
  on('approval', (approval) => {
    upsert(state.approvals, approval);
    paintNav();
    if (state.view === 'approvals') paintMain();
  });
  on('task', (task) => {
    upsert(state.tasks, task);
    if (state.view === 'tasks') paintMain();
  });
  on('task_shot', ({ id, at }) => {
    const task = state.tasks.find((t) => t.id === id);
    if (!task) return;
    task.shotAt = at;
    if (state.view === 'tasks') paintMain();
  });
  on('task_output', ({ id, text }) => {
    const task = state.tasks.find((t) => t.id === id);
    if (!task) return;
    task.outputTail = (task.outputTail + text).slice(-4000);
    if (state.view === 'tasks') paintMain();
  });
  on('nodes', ({ online }) => {
    if (!state.status) return;
    state.status.nodesOnline = online;
    paintHeader();
    if (state.view !== 'chat') paintMain();
  });
  source.onerror = () => (dropped = true);
  source.onopen = async () => {
    if (!dropped) return;
    dropped = false;
    // Anything could have happened while the phone was asleep.
    await refresh();
    repaint();
  };
}

async function refresh() {
  const [status, approvals, tasks] = await Promise.all([api('/api/status'), api('/api/approvals'), api('/api/tasks')]);
  state.status = status;
  state.approvals = approvals.approvals;
  state.tasks = tasks.tasks;
  if (!state.busy) await loadMessages();
}

// --- boot ------------------------------------------------------------------

async function showView() {
  const view = location.hash.slice(1);
  state.view = VIEWS.includes(view) ? view : 'chat';
  if (state.view === 'settings') await loadSettings().catch((err) => (state.notice = err.message));
  render();
}

async function boot() {
  await refresh();
  const google = new URLSearchParams(location.search).get('google');
  if (google) {
    state.notice = google === 'connected' ? 'Google account connected.' : 'Google sign-in failed. Check the server log and try again.';
    history.replaceState(null, '', `/${location.hash}`);
  }
  connectEvents();
  await showView();
}

window.addEventListener('hashchange', () => state.device && showView());
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');

state.device = (await api('/api/session')).device;
if (state.device) await boot();
else render();
