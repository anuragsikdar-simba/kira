import { config, googleConfigured } from './config.js';
import { randomId, randomToken, seal, unseal } from './crypto.js';
import { audit, kvDel, kvGet, kvSet, now } from './db.js';

// Everything Kira's Google tools need. Drive's scope also covers the Docs, Sheets and Slides APIs.
const SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify', // read, archive, mark read
  'https://www.googleapis.com/auth/gmail.compose', // drafts and send
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/contacts.readonly',
  'https://www.googleapis.com/auth/contacts.other.readonly', // people the owner has emailed
  'https://www.googleapis.com/auth/directory.readonly', // colleagues in the Workspace directory
  'https://www.googleapis.com/auth/tasks',
];

// Tests point KIRA_GOOGLE_API_BASE at a local stand-in; production talks to Google directly.
const apiBase = process.env.KIRA_GOOGLE_API_BASE;
/** Absolute URL of a Google API path on `host`. */
export const gurl = (host, path) => (apiBase ? `${apiBase}/${host}${path}` : `https://${host}${path}`);

const REDIRECT = `${config.publicUrl}/api/google/callback`;
const GMAIL = gurl('gmail.googleapis.com', '/gmail/v1/users/me');
const CALENDAR = gurl('www.googleapis.com', '/calendar/v3/calendars/primary');
const BODY_CAP = 20_000;

// --- OAuth -----------------------------------------------------------------

const pendingStates = new Map(); // state -> expiry

export function googleAuthUrl() {
  if (!googleConfigured) throw new Error('Google OAuth client is not configured');
  const state = randomToken(18);
  pendingStates.set(state, now() + 10 * 60_000);
  const params = new URLSearchParams({
    client_id: config.google.clientId,
    redirect_uri: REDIRECT,
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent', // guarantees a refresh token on every connect
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

async function tokenRequest(params) {
  const res = await fetch(gurl('oauth2.googleapis.com', '/token'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: config.google.clientId, client_secret: config.google.clientSecret, ...params }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Google token endpoint: ${body.error_description || body.error || res.status}`);
  return body;
}

function loadTokens() {
  const stored = kvGet('google');
  return stored ? JSON.parse(unseal(stored)) : null;
}
const saveTokens = (tokens) => kvSet('google', seal(JSON.stringify(tokens)));

export async function completeGoogleAuth(code, state) {
  const expiry = pendingStates.get(state);
  pendingStates.delete(state);
  if (!expiry || expiry < now()) throw new Error('Sign-in link expired; start again from Settings');
  const granted = await tokenRequest({ code, redirect_uri: REDIRECT, grant_type: 'authorization_code' });
  if (!granted.refresh_token) throw new Error('Google returned no refresh token');
  const tokens = {
    refreshToken: granted.refresh_token,
    accessToken: granted.access_token,
    expiresAt: now() + granted.expires_in * 1000,
    email: null,
    // What the owner actually ticked on Google's consent page.
    scopes: String(granted.scope || '').split(' ').filter(Boolean),
  };
  saveTokens(tokens);
  tokens.email = (await gfetch(`${GMAIL}/profile`)).emailAddress;
  saveTokens(tokens);
  audit('owner', 'google_connected', { email: tokens.email });
}

export function googleStatus() {
  const tokens = loadTokens();
  return {
    configured: googleConfigured,
    email: tokens?.email ?? null,
    // Connected before a tool existed, or with a box unticked: some tools would fail until the owner reconnects.
    needsReconnect: Boolean(tokens) && !SCOPES.every((scope) => tokens.scopes?.includes(scope)),
  };
}

export function disconnectGoogle(actor) {
  kvDel('google');
  audit(actor, 'google_disconnected');
}

async function accessToken() {
  const tokens = loadTokens();
  if (!tokens) throw new Error('Google account is not connected. Ask the owner to connect it in Settings.');
  if (tokens.expiresAt - 60_000 > now()) return tokens.accessToken;
  const refreshed = await tokenRequest({ refresh_token: tokens.refreshToken, grant_type: 'refresh_token' });
  tokens.accessToken = refreshed.access_token;
  tokens.expiresAt = now() + refreshed.expires_in * 1000;
  saveTokens(tokens);
  return tokens.accessToken;
}

// Google throttles quick back-to-back writes (seen live: create then update on Calendar).
// A throttled request was not carried out, so repeating it is safe.
const RETRY_DELAYS_MS = [1000, 3000];
const throttled = (status, message) => status === 429 || (status === 403 && /rate limit/i.test(message));

async function request(url, { method = 'GET', body, headers } = {}) {
  const json = body !== undefined && typeof body !== 'string' && !Buffer.isBuffer(body);
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${await accessToken()}`, ...(json && { 'Content-Type': 'application/json' }), ...headers },
      body: json ? JSON.stringify(body) : body,
    });
    if (res.ok) return res;
    const message = (await res.json().catch(() => ({}))).error?.message || 'request failed';
    if (throttled(res.status, message) && attempt < RETRY_DELAYS_MS.length) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
      continue;
    }
    const hint = res.status === 403 && /scope|permission/i.test(message) ? ' (reconnect Google in Settings to grant access)' : '';
    throw new Error(`Google API ${res.status}: ${message}${hint}`);
  }
}

/** Calls a Google JSON API as the owner. A plain object body is sent as JSON; a string or Buffer as is. */
export async function gfetch(url, options) {
  const res = await request(url, options);
  return res.status === 204 ? null : res.json().catch(() => null);
}

/** Fetches a text resource (an exported document, a text file) as the owner. */
export async function gtext(url) {
  return (await request(url)).text();
}

// --- Gmail -----------------------------------------------------------------

const header = (msg, name) => msg.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
const decodePart = (data) => Buffer.from(data, 'base64url').toString('utf8');

function htmlToText(html) {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function findPart(payload, mime) {
  if (payload.mimeType === mime && payload.body?.data) return payload;
  for (const part of payload.parts || []) {
    const hit = findPart(part, mime);
    if (hit) return hit;
  }
  return null;
}

function bodyText(payload) {
  const plain = findPart(payload, 'text/plain');
  if (plain) return decodePart(plain.body.data);
  const html = findPart(payload, 'text/html');
  return html ? htmlToText(decodePart(html.body.data)) : '';
}

export async function gmailSearch({ query = 'in:inbox', max = 10 }) {
  const limit = Math.min(Math.max(Number(max) || 10, 1), 25);
  const list = await gfetch(`${GMAIL}/messages?${new URLSearchParams({ q: query, maxResults: limit })}`);
  const fields = 'format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date';
  return Promise.all(
    (list.messages || []).map(async ({ id }) => {
      const msg = await gfetch(`${GMAIL}/messages/${id}?${fields}`);
      return {
        id,
        threadId: msg.threadId,
        from: header(msg, 'From'),
        subject: header(msg, 'Subject'),
        date: header(msg, 'Date'),
        unread: msg.labelIds?.includes('UNREAD') ?? false,
        snippet: msg.snippet,
      };
    }),
  );
}

export async function gmailRead({ id }) {
  const msg = await gfetch(`${GMAIL}/messages/${encodeURIComponent(id)}?format=full`);
  const body = bodyText(msg.payload);
  return {
    id: msg.id,
    threadId: msg.threadId,
    from: header(msg, 'From'),
    to: header(msg, 'To'),
    cc: header(msg, 'Cc'),
    subject: header(msg, 'Subject'),
    date: header(msg, 'Date'),
    body: body.slice(0, BODY_CAP),
    truncated: body.length > BODY_CAP,
  };
}

const oneLine = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
const encodeHeader = (value) =>
  /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;

/** Builds the Gmail API payload; replies inherit the thread and RFC 5322 reply headers. */
async function composeMessage({ to, cc, subject, body, reply_to_message_id: replyTo }) {
  const headers = [`To: ${oneLine(to)}`];
  if (cc) headers.push(`Cc: ${oneLine(cc)}`);
  let threadId;
  if (replyTo) {
    const original = await gfetch(
      `${GMAIL}/messages/${encodeURIComponent(replyTo)}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References`,
    );
    const messageId = header(original, 'Message-ID');
    threadId = original.threadId;
    if (messageId) {
      headers.push(`In-Reply-To: ${messageId}`, `References: ${`${header(original, 'References')} ${messageId}`.trim()}`);
    }
  }
  headers.push(
    `Subject: ${encodeHeader(oneLine(subject))}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
  );
  const encodedBody = Buffer.from(String(body), 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
  const raw = Buffer.from(`${headers.join('\r\n')}\r\n\r\n${encodedBody}`).toString('base64url');
  return threadId ? { raw, threadId } : { raw };
}

export async function gmailCreateDraft(args) {
  const draft = await gfetch(`${GMAIL}/drafts`, { method: 'POST', body: { message: await composeMessage(args) } });
  return { draftId: draft.id, status: 'draft saved, not sent' };
}

export async function gmailSend(args) {
  const sent = await gfetch(`${GMAIL}/messages/send`, { method: 'POST', body: await composeMessage(args) });
  return { messageId: sent.id, threadId: sent.threadId, status: 'sent' };
}

const TRIAGE = {
  archive: { removeLabelIds: ['INBOX'] },
  mark_read: { removeLabelIds: ['UNREAD'] },
  mark_unread: { addLabelIds: ['UNREAD'] },
  star: { addLabelIds: ['STARRED'] },
  unstar: { removeLabelIds: ['STARRED'] },
};

export async function gmailTriage({ ids, action }) {
  if (!TRIAGE[action]) throw new Error(`Unknown action "${action}". Use one of: ${Object.keys(TRIAGE).join(', ')}`);
  if (!Array.isArray(ids) || !ids.length) throw new Error('Give at least one message id');
  await gfetch(`${GMAIL}/messages/batchModify`, { method: 'POST', body: { ids, ...TRIAGE[action] } });
  return { status: 'done', action, messages: ids.length };
}

// --- Calendar --------------------------------------------------------------

const eventView = (e) => ({
  id: e.id,
  summary: e.summary ?? '(no title)',
  start: e.start?.dateTime ?? e.start?.date,
  end: e.end?.dateTime ?? e.end?.date,
  location: e.location,
  attendees: e.attendees?.map((a) => ({ email: a.email, response: a.responseStatus })),
  meetingLink: e.hangoutLink ?? e.conferenceData?.entryPoints?.find((p) => p.entryPointType === 'video')?.uri,
  description: e.description?.slice(0, 2000),
});

export async function calendarList({ time_min: timeMin, time_max: timeMax }) {
  const params = new URLSearchParams({
    timeMin: new Date(timeMin).toISOString(),
    timeMax: new Date(timeMax).toISOString(),
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: '50',
  });
  const data = await gfetch(`${CALENDAR}/events?${params}`);
  return (data.items || []).map(eventView);
}

export async function calendarCreate({ summary, start, end, attendees, description, location, meet }) {
  const event = await gfetch(`${CALENDAR}/events?sendUpdates=all${meet ? '&conferenceDataVersion=1' : ''}`, {
    method: 'POST',
    body: {
      summary,
      description,
      location,
      start: { dateTime: start, timeZone: config.timezone },
      end: { dateTime: end, timeZone: config.timezone },
      attendees: attendees?.map((email) => ({ email })),
      ...(meet && { conferenceData: { createRequest: { requestId: randomId(), conferenceSolutionKey: { type: 'hangoutsMeet' } } } }),
    },
  });
  return eventView(event);
}

/** Changes only the fields given; everything else on the event stays as it is. */
export async function calendarUpdate({ event_id: eventId, summary, start, end, attendees, description, location }) {
  const changes = {
    summary,
    description,
    location,
    start: start && { dateTime: start, timeZone: config.timezone },
    end: end && { dateTime: end, timeZone: config.timezone },
    attendees: attendees?.map((email) => ({ email })),
  };
  const event = await gfetch(`${CALENDAR}/events/${encodeURIComponent(eventId)}?sendUpdates=all`, { method: 'PATCH', body: changes });
  return eventView(event);
}

export async function calendarDelete({ event_id: eventId }) {
  await gfetch(`${CALENDAR}/events/${encodeURIComponent(eventId)}?sendUpdates=all`, { method: 'DELETE' });
  return { status: 'deleted', eventId };
}
