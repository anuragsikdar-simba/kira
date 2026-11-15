import { dailyBrief, journalAdd, listProjects, recall, updateProject } from './knowledge.js';
import { classify, describe } from '../shared/gate.js';
import { db, now } from './db.js';
import * as google from './google.js';
import { createTask, listComputers, listTasks, resolveComputer } from './nodes.js';
import { getProfile, saveProfile } from './profile.js';
import { WORKSPACE_TOOLS } from './tools-workspace.js';

const str = (description) => ({ type: 'string', description });

// How Kira takes part in a meeting, as shown to the owner on the approval card.
const MEETING_MODES = {
  assistant: { title: 'Attend this meeting, take notes and answer when addressed', behaviour: 'She answers aloud only when someone says "Kira".' },
  stand_in: { title: 'Stand in for you at this meeting (rehearsal)', behaviour: 'She listens throughout and answers aloud in the first person, as you.' },
  listen_only: { title: 'Attend this meeting and take notes', behaviour: 'She will not speak.' },
};

/**
 * Every capability Kira has. `gated` tools never run from the model's call: the
 * exact arguments are parked as an approval and run only after the owner taps
 * Approve. `untrusted` marks results that carry third-party text.
 */
export const TOOLS = [
  {
    name: 'gmail_search',
    description: 'Search the owner\'s Gmail. Uses Gmail search syntax (e.g. "is:unread newer_than:2d", "from:anna invoice").',
    parameters: { type: 'object', properties: { query: str('Gmail search query'), max: { type: 'integer', description: 'Max results, 1-25' } }, required: ['query'] },
    untrusted: true,
    run: google.gmailSearch,
  },
  {
    name: 'gmail_read',
    description: 'Read one email in full by message id.',
    parameters: { type: 'object', properties: { id: str('Message id from gmail_search') }, required: ['id'] },
    untrusted: true,
    run: google.gmailRead,
  },
  {
    name: 'gmail_create_draft',
    description: 'Save an email draft in Gmail without sending it. Safe to use freely.',
    parameters: {
      type: 'object',
      properties: {
        to: str('Recipient addresses, comma separated'),
        cc: str('Cc addresses, comma separated'),
        subject: str('Subject line'),
        body: str('Plain-text body'),
        reply_to_message_id: str('Message id this replies to, to keep the thread'),
      },
      required: ['to', 'subject', 'body'],
    },
    run: google.gmailCreateDraft,
  },
  {
    name: 'gmail_send',
    description: 'Send an email as the owner. Requires the owner\'s approval in the app before it goes out.',
    parameters: {
      type: 'object',
      properties: {
        to: str('Recipient addresses, comma separated'),
        cc: str('Cc addresses, comma separated'),
        subject: str('Subject line'),
        body: str('Plain-text body'),
        reply_to_message_id: str('Message id this replies to, to keep the thread'),
      },
      required: ['to', 'subject', 'body'],
    },
    gated: true,
    summarize: (a) => `Send email\nTo: ${a.to}${a.cc ? `\nCc: ${a.cc}` : ''}\nSubject: ${a.subject}\n\n${a.body}`,
    run: google.gmailSend,
  },
  {
    name: 'gmail_triage',
    description: 'Tidy the inbox: archive, mark read or unread, star or unstar one or more emails. Nothing is deleted.',
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'Message ids from gmail_search' },
        action: str('archive, mark_read, mark_unread, star or unstar'),
      },
      required: ['ids', 'action'],
    },
    run: google.gmailTriage,
  },
  {
    name: 'calendar_list',
    description: 'List events on the owner\'s primary calendar between two instants.',
    parameters: {
      type: 'object',
      properties: { time_min: str('Range start, ISO 8601 with offset'), time_max: str('Range end, ISO 8601 with offset') },
      required: ['time_min', 'time_max'],
    },
    untrusted: true,
    run: google.calendarList,
  },
  {
    name: 'calendar_create',
    description: 'Create a calendar event and invite attendees. Requires the owner\'s approval.',
    parameters: {
      type: 'object',
      properties: {
        summary: str('Event title'),
        start: str('Start, ISO 8601 local date-time, e.g. 2026-03-01T15:00:00'),
        end: str('End, ISO 8601 local date-time'),
        attendees: { type: 'array', items: { type: 'string' }, description: 'Attendee email addresses' },
        description: str('Event description'),
        location: str('Location or meeting link'),
        meet: { type: 'boolean', description: 'Attach a new Google Meet video link' },
      },
      required: ['summary', 'start', 'end'],
    },
    gated: true,
    summarize: (a) =>
      `Create calendar event\n${a.summary}\n${a.start} → ${a.end}${a.attendees?.length ? `\nInvite: ${a.attendees.join(', ')}` : ''}${a.location ? `\nWhere: ${a.location}` : ''}${a.meet ? '\nWith a Google Meet link' : ''}${a.description ? `\n\n${a.description}` : ''}`,
    run: google.calendarCreate,
  },
  {
    name: 'calendar_update',
    description: 'Change an existing calendar event: move it, rename it, or change who is invited (attendees are notified). Give only the fields that change. Requires the owner\'s approval.',
    parameters: {
      type: 'object',
      properties: {
        event_id: str('Event id from calendar_list'),
        current: str('The event as it is now (title and time), shown to the owner on the approval card'),
        summary: str('New title'),
        start: str('New start, ISO 8601 local date-time'),
        end: str('New end, ISO 8601 local date-time'),
        attendees: { type: 'array', items: { type: 'string' }, description: 'The complete new attendee list (replaces the old one)' },
        description: str('New description'),
        location: str('New location'),
      },
      required: ['event_id', 'current'],
    },
    gated: true,
    summarize: (a) =>
      `Change calendar event\n${a.current}\n${[
        a.summary && `New title: ${a.summary}`,
        (a.start || a.end) && `New time: ${a.start || '(same start)'} → ${a.end || '(same end)'}`,
        a.attendees && `Attendees become: ${a.attendees.join(', ') || 'nobody'}`,
        a.location && `New location: ${a.location}`,
        a.description && `New description: ${a.description}`,
      ].filter(Boolean).join('\n')}`,
    run: google.calendarUpdate,
  },
  {
    name: 'calendar_delete',
    description: 'Delete a calendar event (attendees are notified). Requires the owner\'s approval.',
    parameters: {
      type: 'object',
      properties: { event_id: str('Event id from calendar_list'), summary: str('Event title and time, shown to the owner on the approval card') },
      required: ['event_id', 'summary'],
    },
    gated: true,
    summarize: (a) => `Delete calendar event\n${a.summary}\n(id ${a.event_id})`,
    run: google.calendarDelete,
  },
  {
    name: 'computer_task',
    description:
      'Hand a task to the agent running on one of the owner\'s computers (listed under State). It can use the desktop, browser, files and shell: anything with no API here (ordering, web forms, apps, documents). Runs in the background after the owner approves; check progress with task_status. Write the instruction as a complete, self-contained brief.',
    parameters: {
      type: 'object',
      properties: {
        instruction: str('Complete brief for the computer agent, including what to report back'),
        computer: str('Name of the computer to use. Omit to use whichever linked computer is free; set it when the task needs a specific machine or operating system.'),
      },
      required: ['instruction'],
    },
    gated: true,
    reportsLater: true,
    // Fails the call up front, so the owner is never asked to approve a task for a computer that does not exist.
    check: (a) => void (a.computer && resolveComputer(a.computer)),
    summarize: (a) => {
      const verdict = classify(a.instruction);
      // Commands pasted into the brief get named on the card; the executor also refuses them at run time.
      const warning = verdict.risk === 'safe' ? '' : `\n\nSafety check: ${describe(verdict)}${verdict.risk === 'irreversible' ? '. The computer will refuse these steps and report them back.' : ''}`;
      return `Run on ${a.computer ? resolveComputer(a.computer).name : 'any free computer'}\n\n${a.instruction}${warning}`;
    },
    run: ({ instruction, computer }, { approvalId }) => {
      const target = computer ? resolveComputer(computer) : null;
      const task = createTask(instruction, { approvalId, targetNodeId: target?.id ?? null });
      return { taskId: task.id, status: task.status, computer: task.computer, computersOnline: listComputers().filter((c) => c.online).length };
    },
  },
  {
    name: 'meeting_attend',
    description:
      'Send Kira into a Google Meet call on the owner\'s behalf. She joins from one of the owner\'s computers as the owner\'s Google account, camera off, with live captions on, and says in the meeting chat that an AI assistant is present. She always takes notes and posts a summary with action items in this conversation when the call ends. How she takes part is set by `mode`: "assistant" (default) answers aloud only when someone says "Kira", within the brief; "stand_in" is for rehearsals such as a mock interview, where she listens throughout and answers in the first person as the owner, from the saved profile and the brief; "listen_only" never speaks. Requires the owner\'s approval. Stop early by cancelling the task.',
    parameters: {
      type: 'object',
      properties: {
        link: str('The Google Meet link, e.g. https://meet.google.com/abc-defg-hij'),
        title: str('What the meeting is, shown on the approval card and in the notes'),
        mode: str('assistant (default), stand_in or listen_only'),
        brief: str('What Kira should know and may say for the owner in this meeting: positions, answers, limits. Other participants can get this out of her, so nothing confidential.'),
        share_profile: { type: 'boolean', description: 'In assistant mode, also let her answer questions about the owner\'s background from the saved profile (always on in stand_in mode)' },
        admit_guests: { type: 'boolean', description: 'Let in people who ask to join the call, such as outside guests when the owner is not there to admit them. Default: only in stand_in mode.' },
        computer: str('Name of the computer to join from; omit to use any free one'),
      },
      required: ['link'],
    },
    gated: true,
    reportsLater: true,
    check: (a) => {
      if (!/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(\?.*)?$/.test(String(a.link).trim())) throw new Error('Only Google Meet links (https://meet.google.com/abc-defg-hij) are supported for now');
      if (a.mode && !MEETING_MODES[a.mode]) throw new Error(`Unknown mode "${a.mode}". Use one of: ${Object.keys(MEETING_MODES).join(', ')}`);
      if (a.mode === 'stand_in' && !getProfile() && !a.brief?.trim()) throw new Error('Standing in needs something to speak from: save the owner\'s profile with profile_save, or give a brief');
      if (a.computer) resolveComputer(a.computer);
    },
    summarize: (a) => {
      const mode = a.mode || 'assistant';
      const usesProfile = mode !== 'listen_only' && (mode === 'stand_in' || a.share_profile) && Boolean(getProfile());
      return [
        MEETING_MODES[mode].title,
        a.title || 'Google Meet call',
        String(a.link).trim(),
        '',
        `Kira joins as you from ${a.computer ? resolveComputer(a.computer).name : 'any free computer'}, camera off, and says in the meeting chat that an AI assistant is present.`,
        MEETING_MODES[mode].behaviour,
        ...((a.admit_guests ?? mode === 'stand_in') ? ['She lets in anyone who asks to join the call.'] : []),
        ...(mode === 'listen_only' ? [] : [`Her brief:\n${a.brief?.trim() || '(none)'}`, usesProfile ? 'She may also draw on your saved profile.' : 'She is not given your saved profile.']),
      ].join('\n');
    },
    run: ({ link, title, mode = 'assistant', brief, share_profile: shareProfile, admit_guests: admitGuests, computer }, { approvalId }) => {
      const target = computer ? resolveComputer(computer) : null;
      const task = createTask(`${title || 'Google Meet call'}\n${String(link).trim()}`, {
        approvalId,
        targetNodeId: target?.id ?? null,
        meeting: { link: String(link).trim(), mode, brief, shareProfile: Boolean(shareProfile), admitGuests: admitGuests ?? mode === 'stand_in' },
      });
      return { taskId: task.id, status: task.status, computer: task.computer, note: 'Notes will be posted in the conversation when the meeting ends.' };
    },
  },
  {
    name: 'profile_save',
    description: 'Save the owner\'s professional profile (their resume, as plain text), replacing any earlier one. Kira draws on it when she stands in for the owner in a meeting, and only in meetings where the owner allows it.',
    parameters: { type: 'object', properties: { text: str('The full profile: roles, dates, employers, achievements, education, skills') }, required: ['text'] },
    run: ({ text }) => saveProfile(text, 'kira'),
  },
  {
    name: 'profile_read',
    description: 'Read the owner\'s saved professional profile.',
    parameters: { type: 'object', properties: {} },
    run: () => ({ profile: getProfile() ?? 'No profile has been saved yet.' }),
  },
  {
    name: 'task_status',
    description: 'Status and results of recent computer tasks.',
    parameters: { type: 'object', properties: {} },
    untrusted: true,
    run: () =>
      listTasks(8).map((t) => ({ id: t.id, status: t.status, computer: t.computer, instruction: t.instruction.slice(0, 300), result: t.result, outputTail: t.outputTail.slice(-1500) })),
  },
  {
    name: 'remember',
    description: 'Store a durable fact or preference about the owner (people, habits, standing instructions). It is shown to you in every future conversation.',
    parameters: { type: 'object', properties: { text: str('The fact, one sentence') }, required: ['text'] },
    run: ({ text }) => {
      const { lastInsertRowid } = db.prepare('INSERT INTO memories (text, created_at) VALUES (?, ?)').run(String(text).slice(0, 500), now());
      return { remembered: Number(lastInsertRowid) };
    },
  },
  {
    name: 'forget',
    description: 'Delete a stored memory by its number.',
    parameters: { type: 'object', properties: { id: { type: 'integer', description: 'Memory number' } }, required: ['id'] },
    run: ({ id }) => ({ forgotten: db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes > 0 }),
  },
  {
    name: 'recall',
    description: 'Search everything you know: memories, people, and the journal of past tasks, meetings, decisions and project activity. Use it before saying you do not know or remember something, and when the owner refers to something from the past.',
    parameters: { type: 'object', properties: { query: str('Words to look for, e.g. a person, project or topic') }, required: ['query'] },
    untrusted: true,
    run: ({ query }) => recall(query, 8),
  },
  {
    name: 'forget_person',
    description: 'Delete what you know about a person, by name.',
    parameters: { type: 'object', properties: { name: str('The person\'s name') }, required: ['name'] },
    run: ({ name }) => ({ forgotten: db.prepare('DELETE FROM people WHERE name = ?').run(name).changes > 0 }),
  },
  {
    name: 'journal_add',
    description: 'Write an entry in your journal: a decision the owner made, something worth noticing, or a milestone reached. Use it for things that should be findable later with recall but are not standing facts about the owner.',
    parameters: {
      type: 'object',
      properties: {
        kind: str('decision, observation or milestone'),
        title: str('One line'),
        body: str('Detail, optional'),
        project: str('Project id this is about, optional'),
        importance: { type: 'integer', description: '1-10, default 5' },
      },
      required: ['kind', 'title'],
    },
    check: (a) => {
      if (!['decision', 'observation', 'milestone'].includes(a.kind)) throw new Error('kind must be decision, observation or milestone');
    },
    run: ({ kind, title, body, project, importance }) => ({ id: journalAdd({ kind, title, body, projectId: project ?? null, importance: importance ?? 5, source: 'kira' }) }),
  },
  {
    name: 'project_list',
    description: 'The code projects your computers report: goal, last commit, uncommitted files, and whether work has gone quiet. Projects appear on their own for repositories listed in a computer\'s KIRA_REPOS.',
    parameters: { type: 'object', properties: {} },
    untrusted: true,
    run: () => listProjects(),
  },
  {
    name: 'project_update',
    description: 'Set what a project is for (its goal, i.e. what finished looks like), its status (active, paused, done, archived), how many days of silence count as stale, or rename it.',
    parameters: {
      type: 'object',
      properties: {
        id: str('Project id from project_list'),
        goal: str('What finished looks like'),
        status: str('active, paused, done or archived'),
        cadence_days: { type: 'integer', description: 'Days without a commit before it counts as stale, 1-365' },
        name: str('New display name'),
      },
      required: ['id'],
    },
    run: ({ id, ...fields }) => updateProject(id, fields),
  },
  {
    name: 'daily_brief',
    description: 'What changed in the last day and what is worth doing next: finished and failed tasks, project activity, approvals waiting, stale projects. Use it when the owner asks what is going on or what to do, then say it in your own words, briefly.',
    parameters: { type: 'object', properties: {} },
    untrusted: true,
    run: () => dailyBrief(),
  },
  ...WORKSPACE_TOOLS,
];

export const toolByName = new Map(TOOLS.map((tool) => [tool.name, tool]));

export const toolSchemas = TOOLS.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } }));

/** Returns an error string when the arguments cannot be used; null when they can. */
export function validateArgs(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'Arguments must be a JSON object';
  const missing = (tool.parameters.required || []).filter((key) => args[key] === undefined || args[key] === '');
  if (missing.length) return `Missing required arguments: ${missing.join(', ')}`;
  try {
    tool.check?.(args);
    return null;
  } catch (err) {
    return err.message;
  }
}
