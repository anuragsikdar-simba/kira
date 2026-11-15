# Kira

A personal executive assistant you reach from any device. Three parts:

| Part | Where it runs | What it does |
|---|---|---|
| Control plane (`server/`) | Always-on machine | Auth, conversation, memory, tools, approval gate, task queue, push |
| PWA (`web/`) | Phone, tablet, any browser | Chat, voice, approvals, tasks, settings |
| Executor node (`node-agent/`) | The computer Kira controls | Dials out to the control plane and runs approved tasks through `omp` |

Voice is an ElevenLabs Realtime speech-to-speech model (`eleven_realtime_v1_max`
by default). It hears, reasons and speaks on ElevenLabs' side; this server stays
in charge of what matters:

- **Tools:** the model can only *request* a Kira tool. The PWA relays the request
  to this server, which runs it or parks it for approval, exactly as for chat.
- **Context:** each call starts with live state, memory and the recent
  transcript from this server.
- **Transcript:** everything said aloud is recorded here, so typed chat (a
  separate LLM, `KIRA_LLM_*`) knows what was said by voice and vice versa.

## Safety model

- Sending email, changing the calendar and running anything on a computer never
  execute from the model's tool call. The exact arguments are parked as an
  approval; they run only when you tap **Approve**. This is enforced in
  `server/brain.js` / `server/approvals.js`, not in the prompt.
- Email, calendar and task output are passed to the model marked as untrusted.
- **Stop all** cancels every task and rejects every pending approval.
- Devices link with a one-time code and can be revoked. Node tokens likewise.
- Google tokens are encrypted at rest with `KIRA_SECRET`.
- Every action is written to the `audit` table (`GET /api/audit`).

## Setup

Needs Node 24+.

```sh
npm install
npm run setup          # writes .env with generated secrets
```

### 1. Public HTTPS URL

Phones and tablets need HTTPS (service worker, microphone). The server listens
on loopback only; put a tunnel in front of it. With Tailscale, private to your
own devices:

```sh
tailscale serve --bg 8787
```

Set `KIRA_PUBLIC_URL` in `.env` to the machine's `https://…ts.net` name. Use
`tailscale funnel` instead only if a device outside your tailnet must reach it.
The server machine's own browser can always use `http://localhost:8787`.

### 2. Brain

Any OpenAI-compatible chat-completions endpoint with tool calling. For Gemini,
keep the default `KIRA_LLM_BASE_URL`, and set `KIRA_LLM_API_KEY` (from Google AI
Studio) and `KIRA_LLM_MODEL` (a fast tool-calling model).

### 3. Start and link your first device

```sh
npm start
```

The console prints a pairing code. Open `KIRA_PUBLIC_URL` on your phone, enter
it, then add Kira to the Home Screen. `npm run pair` prints a new code later.

### 4. Google

1. Google Cloud Console → create a project → enable these APIs: **Gmail**, **Google Calendar**,
   **Google Drive**, **Google Docs**, **Google Sheets**, **Google Slides**, **People**, **Google Tasks**.
2. OAuth consent screen: *Internal* on Google Workspace (no verification, no weekly re-login);
   otherwise *External* with yourself as a test user.
3. Credentials → OAuth client ID → *Web application* → redirect URI
   `<KIRA_PUBLIC_URL>/api/google/callback`.
4. Put the client id and secret in `.env`, restart, then **Settings → Google → Connect**.

Scopes requested: `gmail.modify`, `gmail.compose`, `calendar.events`, `drive` (also covers
Docs, Sheets and Slides), `contacts.readonly`, `contacts.other.readonly`, `directory.readonly`,
`tasks`. If a tool is added later that needs a new scope, Settings shows **Reconnect**.

What Kira can do with them (`server/tools.js`, `server/tools-workspace.js`):

| Area | Runs straight away | Needs your approval |
|---|---|---|
| Gmail | search, read, draft, archive / mark read / star | send |
| Calendar | list | create (optionally with a Meet link), change, delete |
| Drive | search, read | share |
| Docs | create | append, replace text |
| Sheets | read, create | append rows, overwrite cells |
| Slides | create | |
| Forms | create (with questions), read responses | |
| Contacts | search contacts, past correspondents, directory | |
| Tasks | list, add, complete | |

### 5. Voice

Put `ELEVENLABS_API_KEY` (and optionally `ELEVENLABS_VOICE_ID` for your cloned
voice) in `.env`, then:

```sh
npm run voice:setup    # creates the agent and its tools, saves ELEVENLABS_AGENT_ID
npm start
```

Re-run `npm run voice:setup` after changing tools, the prompt, the voice or
`ELEVENLABS_REALTIME_MODEL`; it updates the same agent. Realtime models are
rolling out per workspace: if yours lacks them the script prints ElevenLabs'
`Realtime models are not available for this workspace` error.

### 6. The computers Kira controls

Link as many as you like (macOS, Windows or Linux, each with `omp` installed and
logged in). Each reports its operating system; Kira picks a free one, or the one
you name ("do it on the Windows laptop").

On the machine that runs the control plane:

```sh
npm run node:add -- "Office Mac mini" --here   # writes node-agent/.env
```

For any other machine, run `npm run node:add -- "Windows laptop"` (or use
**Settings → Computers → Add**) and put the two printed lines in
`node-agent/.env` in a copy of this repo there, after `npm install`.

Optional: `KIRA_WORKDIR` (default `~/kira-work`), `KIRA_TASK_MAX_TIME`
(default `30m`), `KIRA_TASK_MAX_COST` (USD per task, default `5`, enforced by
omp), `KIRA_OMP_BIN`.

**The safety gate.** Approving a task lets omp run unattended, so every omp run
loads `node-agent/gate-hook.js`, which blocks irreversible commands before they
execute: `git reset --hard`, `git clean`, `git restore`, `git push`, `rm -rf`,
mutating HTTP calls, registry writes, and similar (`shared/gate.js`). It matches
git verbs through any global options such as `-C <path>`, the spelling that
slipped past an earlier version and destroyed uncommitted work. The agent is told
to finish the rest of the task and report what was blocked. File writes are not
scanned. The same rules add a "Safety check" line to the approval card when the
brief itself contains such a command. It is a denylist and it leaks, so treat it
as a safety net, not a sandbox. `npm run probe:gate` runs its regression cases.

**Learning and projects.** Kira learns on her own. A few seconds after you stop
talking (typed or spoken), a background pass reads what you said and keeps
durable facts and the people in your life. It uses only your own words: email,
documents, task output and meeting transcripts never feed it, and anything that
looks like a secret is dropped. Everything shows up in **Settings → What Kira
remembers** and **People Kira knows**, marked "Kira picked this up", and each
item can be forgotten. `KIRA_LEARN=off` switches it off. She searches all of it,
plus a journal of finished tasks, meeting notes and decisions, with `recall`.

Set `KIRA_REPOS` in a computer's `node-agent/.env` (paths separated by `;` on
Windows, `:` elsewhere) and that computer reports the git repositories in them
every 15 minutes. They become projects: ask Kira for the `daily_brief`, give a
project a goal with `project_update`, and she flags the ones that have gone
quiet. Re-run `npm run voice:setup` after updating so the voice agent gets the
new tools.

**The task browser.** Web tasks run in a Chrome profile that belongs to Kira on
that computer (`~/.kira/browser-profile`). It runs hidden, so your screen stays
free, and it keeps its logins between tasks. It starts out signed in to nothing;
sign in to the sites Kira should use for you, once per computer:

```sh
npm run browser:login                       # opens a window at Google sign-in
npm run browser:login -- https://amazon.in  # or any other site
```

Close the window when done. Settings: `KIRA_BROWSER_PROFILE`, `KIRA_BROWSER_PORT`
(default 9333, loopback only), `KIRA_CHROME_BIN`, and `KIRA_TASK_BROWSER=off` to
fall back to omp's throwaway browser.

**Meetings (Google Meet).** "Kira, join https://meet.google.com/abc-defg-hij; if
they ask, we can deliver by the 20th" creates an approval showing the brief.
Once approved, a computer joins the call in the task browser as the Google
account signed in there, camera off, turns on live captions, and posts one line
in the meeting chat saying an AI assistant is present.

- *Notes.* Everything is read from Meet's captions. When the call ends the notes
  (summary, decisions, action items, what Kira said for you) are posted in your
  conversation; the full transcript stays on the task.
- *Avatar.* Off by default, she joins with the camera off. Set
  `KIRA_MEETING_AVATAR=on` in that computer's `node-agent/.env` (and run `npm run
  build` there) and, in meetings where she can speak, her avatar is the camera:
  a hooded figure whose mouth follows her voice. Other participants see it in
  place of a blank tile, so turn it on only if you want that. Listen-only
  meetings never show it, and the chat notice that an AI is present is posted
  either way. It renders in software inside the task browser, so expect it to use
  some CPU.
- *Conversation.* When someone says "Kira", she listens for about 15 seconds and
  answers aloud in her ElevenLabs voice, and keeps listening briefly for a
  follow-up. She uses a separate voice agent with no tools, and knows only the
  meeting title and your brief; for anything else she says she will check with
  you. Meeting audio is sent to ElevenLabs only during those windows, and the
  voice session is closed after a minute of not being addressed, so voice time
  is billed for the exchanges, not the whole meeting.
- *Standing in (rehearsals).* "Stand in for me at this link, it's a mock
  interview" puts her in the conversation for the whole call, answering in the
  first person as you, from your saved profile and the brief. Save the profile
  first by pasting your resume into the chat ("save this as my profile");
  Settings shows that one is held and lets you delete it. In this mode the voice
  session, and the meeting audio, run for the whole call. She still says in the
  meeting chat that she is an AI assistant, and says so if asked.
- *Guests.* Because she joins as your account, she is the host when you are not
  there. In stand-in mode, or when you ask, she lets in people who ask to join.
- *Leaving.* When the call ends, when everyone else has gone (she waits 15
  minutes for the first person), after three hours, or when you cancel the task.
  Say "listen only" to keep her silent.

The computer must stay connected for the length of the meeting.

### 7. Keep it running

```sh
npm run service -- install          # whatever this machine hosts: server, node, or both
npm run service -- status
npm run service -- uninstall
```

macOS uses launchd user agents, Windows uses Task Scheduler. Both start at login
inside the desktop session and restart after a crash; logs go to `data/logs/`.
Desktop control needs that session logged in and unlocked, so use a dedicated
user or VM, enable automatic login, and disable sleep.

## Running the server on a VPS

The control plane can live on a Linux VPS with a public hostname; computers
then only dial out to it and no tunnel is needed.

- Layout on the server: user `kira`, code and data in `/opt/kira/app`, a private
  Node in `/opt/kira/node`, systemd unit `kira-server`.
- HTTPS: `deploy/Caddyfile` is a complete config for a server with nothing else
  on ports 80/443. If another Caddy already owns them, add the same site block
  to it and set `KIRA_HOST` to an address that proxy can reach.
- The server's `.env` and database exist only on the VPS.

Day to day, from a development checkout with `deploy/vps.env` filled in:

```sh
deploy/vps.sh push                   # ship this checkout's code, restart
deploy/vps.sh pair                   # one-time code to link a phone or browser
deploy/vps.sh node-add "Windows laptop"
deploy/vps.sh voice-setup
deploy/vps.sh status                 # or: logs
```

## Test

```sh
npm test
```

Runs the real server and node agent against a scripted LLM and a stub `omp`:
pairing, the turn loop, the approval gate, task dispatch, the voice relay.
