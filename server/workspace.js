// Google Workspace beyond mail and calendar: Drive, Docs, Sheets, Slides,
// Contacts and Tasks, all called as the owner through the shared Google client.
import { gfetch, gtext, gurl } from './google.js';

const DRIVE = gurl('www.googleapis.com', '/drive/v3');
const DRIVE_UPLOAD = gurl('www.googleapis.com', '/upload/drive/v3');
const DOCS = gurl('docs.googleapis.com', '/v1/documents');
const SHEETS = gurl('sheets.googleapis.com', '/v4/spreadsheets');
const SLIDES = gurl('slides.googleapis.com', '/v1/presentations');
const PEOPLE = gurl('people.googleapis.com', '/v1');
const TASKS = gurl('tasks.googleapis.com', '/tasks/v1/lists/@default/tasks');
const FORMS = gurl('forms.googleapis.com', '/v1/forms');

const MIME = {
  doc: 'application/vnd.google-apps.document',
  sheet: 'application/vnd.google-apps.spreadsheet',
  slides: 'application/vnd.google-apps.presentation',
  folder: 'application/vnd.google-apps.folder',
  pdf: 'application/pdf',
};
const KIND = Object.fromEntries(Object.entries(MIME).map(([kind, mime]) => [mime, kind]));
const TEXT_CAP = 30_000;
const id = encodeURIComponent;
const capped = (text) => ({ text: text.slice(0, TEXT_CAP), truncated: text.length > TEXT_CAP });

// --- Drive -----------------------------------------------------------------

const fileView = (f) => ({
  id: f.id,
  name: f.name,
  kind: KIND[f.mimeType] ?? f.mimeType,
  modified: f.modifiedTime,
  owner: f.owners?.[0]?.displayName,
  link: f.webViewLink,
});

export async function driveSearch({ query, type, max = 10 }) {
  if (type && !MIME[type]) throw new Error(`Unknown type "${type}". Use one of: ${Object.keys(MIME).join(', ')}`);
  const clauses = ['trashed = false'];
  // fullText matches both file names and contents.
  if (query) clauses.push(`fullText contains '${String(query).replace(/[\\']/g, '\\$&')}'`);
  if (type) clauses.push(`mimeType = '${MIME[type]}'`);
  const params = new URLSearchParams({
    q: clauses.join(' and '),
    pageSize: String(Math.min(Math.max(Number(max) || 10, 1), 25)),
    fields: 'files(id,name,mimeType,modifiedTime,owners(displayName),webViewLink)',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  // Drive rejects an explicit sort order together with a fullText search.
  if (!query) params.set('orderBy', 'modifiedTime desc');
  return ((await gfetch(`${DRIVE}/files?${params}`)).files || []).map(fileView);
}

const EXPORT_AS = { [MIME.doc]: 'text/plain', [MIME.sheet]: 'text/csv', [MIME.slides]: 'text/plain' };
const READABLE = /^text\/|^application\/(json|xml|x-yaml|javascript)$/;

export async function driveRead({ file_id: fileId }) {
  const file = await gfetch(`${DRIVE}/files/${id(fileId)}?fields=id,name,mimeType,size,modifiedTime,owners(displayName),webViewLink&supportsAllDrives=true`);
  const view = fileView(file);
  if (EXPORT_AS[file.mimeType]) {
    const text = await gtext(`${DRIVE}/files/${id(fileId)}/export?mimeType=${id(EXPORT_AS[file.mimeType])}`);
    const note = file.mimeType === MIME.sheet ? 'First sheet only, as CSV. Use sheets_read for other sheets or exact ranges.' : undefined;
    return { ...view, ...capped(text), note };
  }
  if (READABLE.test(file.mimeType) && Number(file.size) <= 1_000_000) {
    return { ...view, ...capped(await gtext(`${DRIVE}/files/${id(fileId)}?alt=media&supportsAllDrives=true`)) };
  }
  return { ...view, note: 'This file type cannot be read as text here. Share the link, or use a computer task to open it.' };
}

export async function driveShare({ file_id: fileId, email, role = 'reader' }) {
  if (!['reader', 'commenter', 'writer'].includes(role)) throw new Error('role must be reader, commenter or writer');
  await gfetch(`${DRIVE}/files/${id(fileId)}/permissions?sendNotificationEmail=true&supportsAllDrives=true`, {
    method: 'POST',
    body: { type: 'user', role, emailAddress: email },
  });
  return { status: 'shared', email, role };
}

/** Creates a Google-native file, converting `content` (text/plain or text/csv) when given. */
async function createFile(name, mimeType, content, contentType) {
  const metadata = { name, mimeType };
  const fields = 'fields=id,name,mimeType,webViewLink';
  if (!content) return fileView(await gfetch(`${DRIVE}/files?${fields}`, { method: 'POST', body: metadata }));
  const boundary = `kira${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  const body = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(metadata),
    `--${boundary}`,
    `Content-Type: ${contentType}; charset=UTF-8`,
    '',
    content,
    `--${boundary}--`,
    '',
  ].join('\r\n');
  return fileView(
    await gfetch(`${DRIVE_UPLOAD}/files?uploadType=multipart&${fields}`, {
      method: 'POST',
      body,
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    }),
  );
}

// --- Docs ------------------------------------------------------------------

export const docsCreate = ({ title, content }) => createFile(title, MIME.doc, content, 'text/plain');

export async function docsAppend({ document_id: documentId, text }) {
  await gfetch(`${DOCS}/${id(documentId)}:batchUpdate`, {
    method: 'POST',
    body: { requests: [{ insertText: { endOfSegmentLocation: {}, text: `\n${text}` } }] },
  });
  return { status: 'appended', characters: text.length };
}

export async function docsReplace({ document_id: documentId, find, replace }) {
  const result = await gfetch(`${DOCS}/${id(documentId)}:batchUpdate`, {
    method: 'POST',
    body: { requests: [{ replaceAllText: { containsText: { text: find, matchCase: true }, replaceText: replace } }] },
  });
  const changed = result.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0;
  return { status: changed ? 'replaced' : 'text not found, nothing changed', occurrences: changed };
}

// --- Sheets ----------------------------------------------------------------

const ROW_CAP = 200;
const quoteSheet = (name) => `'${String(name).replace(/'/g, "''")}'`;
const csvCell = (cell) => (/[",\r\n]/.test(String(cell ?? '')) ? `"${String(cell).replace(/"/g, '""')}"` : String(cell ?? ''));
const toCsv = (rows) => rows.map((row) => row.map(csvCell).join(',')).join('\r\n');

function assertRows(rows, name) {
  if (!Array.isArray(rows) || !rows.length || !rows.every(Array.isArray)) throw new Error(`${name} must be a list of rows, each row a list of cell values`);
}

export async function sheetsRead({ spreadsheet_id: spreadsheetId, range }) {
  const base = `${SHEETS}/${id(spreadsheetId)}`;
  let overview;
  if (!range) {
    const meta = await gfetch(`${base}?fields=properties.title,sheets.properties(title,gridProperties(rowCount,columnCount))`);
    const sheets = (meta.sheets || []).map((s) => ({ name: s.properties.title, rows: s.properties.gridProperties?.rowCount, columns: s.properties.gridProperties?.columnCount }));
    overview = { title: meta.properties?.title, sheets };
    range = `${quoteSheet(sheets[0]?.name ?? 'Sheet1')}!A1:Z50`;
  }
  const data = await gfetch(`${base}/values/${id(range)}`);
  const values = data.values || [];
  return { ...overview, range: data.range, values: values.slice(0, ROW_CAP), truncated: values.length > ROW_CAP };
}

export async function sheetsWrite({ spreadsheet_id: spreadsheetId, range, values }) {
  assertRows(values, 'values');
  const result = await gfetch(`${SHEETS}/${id(spreadsheetId)}/values/${id(range)}?valueInputOption=USER_ENTERED`, { method: 'PUT', body: { values } });
  return { status: 'written', range: result.updatedRange, cells: result.updatedCells };
}

export async function sheetsAppend({ spreadsheet_id: spreadsheetId, sheet, rows }) {
  assertRows(rows, 'rows');
  const target = sheet ? quoteSheet(sheet) : 'A1';
  const result = await gfetch(`${SHEETS}/${id(spreadsheetId)}/values/${id(target)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, {
    method: 'POST',
    body: { values: rows },
  });
  return { status: 'appended', range: result.updates?.updatedRange, rows: result.updates?.updatedRows };
}

export function sheetsCreate({ title, rows }) {
  if (rows) assertRows(rows, 'rows');
  return createFile(title, MIME.sheet, rows && toCsv(rows), 'text/csv');
}

// --- Slides ----------------------------------------------------------------

export async function slidesCreate({ title, slides }) {
  if (!Array.isArray(slides) || !slides.length) throw new Error('slides must be a list of { title, body }');
  const deck = await gfetch(SLIDES, { method: 'POST', body: { title } });
  // A new deck starts with one empty title slide; replace it with the requested slides.
  const requests = (deck.slides || []).map((slide) => ({ deleteObject: { objectId: slide.objectId } }));
  slides.forEach((slide, i) => {
    const page = `kira_slide_${i}`;
    requests.push({
      createSlide: {
        objectId: page,
        slideLayoutReference: { predefinedLayout: 'TITLE_AND_BODY' },
        placeholderIdMappings: [
          { layoutPlaceholder: { type: 'TITLE', index: 0 }, objectId: `${page}_title` },
          { layoutPlaceholder: { type: 'BODY', index: 0 }, objectId: `${page}_body` },
        ],
      },
    });
    if (slide.title) requests.push({ insertText: { objectId: `${page}_title`, text: String(slide.title) } });
    if (slide.body) requests.push({ insertText: { objectId: `${page}_body`, text: String(slide.body) } });
  });
  await gfetch(`${SLIDES}/${id(deck.presentationId)}:batchUpdate`, { method: 'POST', body: { requests } });
  return { id: deck.presentationId, name: title, kind: 'slides', slides: slides.length, link: `https://docs.google.com/presentation/d/${deck.presentationId}/edit` };
}

// --- Forms -----------------------------------------------------------------

const CHOICE = { dropdown: 'DROP_DOWN', multiple_choice: 'RADIO', checkboxes: 'CHECKBOX' };

function questionBody({ type = 'short_answer', options }) {
  if (CHOICE[type]) {
    if (!Array.isArray(options) || !options.length) throw new Error(`A ${type} question needs a list of options`);
    return { choiceQuestion: { type: CHOICE[type], options: options.map((value) => ({ value: String(value) })) } };
  }
  if (type === 'short_answer') return { textQuestion: { paragraph: false } };
  if (type === 'paragraph') return { textQuestion: { paragraph: true } };
  if (type === 'date') return { dateQuestion: {} };
  if (type === 'time') return { timeQuestion: {} };
  throw new Error(`Unknown question type "${type}". Use short_answer, paragraph, dropdown, multiple_choice, checkboxes, date or time`);
}

export async function formsCreate({ title, description, questions }) {
  if (!Array.isArray(questions) || !questions.length) throw new Error('questions must be a list of { title, type, options }');
  // Built before anything is created, so a bad question cannot leave a half-made form behind.
  const requests = questions.map((question, index) => ({
    createItem: {
      item: { title: String(question.title), questionItem: { question: { required: Boolean(question.required), ...questionBody(question) } } },
      location: { index },
    },
  }));
  if (description) requests.unshift({ updateFormInfo: { info: { description }, updateMask: 'description' } });

  // Google only accepts the title at creation; everything else goes in as an update.
  const form = await gfetch(FORMS, { method: 'POST', body: { info: { title, documentTitle: title } } });
  await gfetch(`${FORMS}/${id(form.formId)}:batchUpdate`, { method: 'POST', body: { requests } });
  // Forms made through the API start unpublished; open it so the link can be filled in.
  await gfetch(`${FORMS}/${id(form.formId)}:setPublishSettings`, {
    method: 'POST',
    body: { publishSettings: { publishState: { isPublished: true, isAcceptingResponses: true } } },
  });
  return {
    id: form.formId,
    name: title,
    kind: 'form',
    questions: questions.length,
    fillLink: form.responderUri,
    editLink: `https://docs.google.com/forms/d/${form.formId}/edit`,
  };
}

const answerText = (answer) => (answer.textAnswers?.answers || []).map((a) => a.value).join(', ');

export async function formsResponses({ form_id: formId, max = 50 }) {
  const [form, data] = await Promise.all([gfetch(`${FORMS}/${id(formId)}`), gfetch(`${FORMS}/${id(formId)}/responses`)]);
  const titles = new Map();
  for (const item of form.items || []) {
    const questionId = item.questionItem?.question?.questionId;
    if (questionId) titles.set(questionId, item.title);
  }
  const all = (data.responses || []).sort((a, b) => (a.lastSubmittedTime < b.lastSubmittedTime ? 1 : -1));
  const limit = Math.min(Math.max(Number(max) || 50, 1), 200);
  return {
    form: form.info?.title,
    total: all.length,
    // Newest first.
    responses: all.slice(0, limit).map((response) => ({
      submitted: response.lastSubmittedTime,
      answers: Object.fromEntries(Object.entries(response.answers || {}).map(([questionId, answer]) => [titles.get(questionId) ?? questionId, answerText(answer)])),
    })),
  };
}

// --- Contacts --------------------------------------------------------------

const READ_MASK = 'names,emailAddresses,phoneNumbers,organizations';
const personView = (p, source) => ({
  name: p.names?.[0]?.displayName,
  emails: (p.emailAddresses || []).map((e) => e.value),
  phones: (p.phoneNumbers || []).map((n) => n.value),
  organization: p.organizations?.[0]?.name,
  title: p.organizations?.[0]?.title,
  source,
});

/** Searches saved contacts, people the owner has emailed, and the Workspace directory. */
export async function contactsSearch({ query }) {
  const q = id(query);
  const lookups = [
    ['contact', `${PEOPLE}/people:searchContacts?query=${q}&readMask=${READ_MASK}&pageSize=10`, (r) => (r.results || []).map((x) => x.person)],
    ['emailed before', `${PEOPLE}/otherContacts:search?query=${q}&readMask=names,emailAddresses,phoneNumbers&pageSize=10`, (r) => (r.results || []).map((x) => x.person)],
    ['directory', `${PEOPLE}/people:searchDirectoryPeople?query=${q}&readMask=${READ_MASK}&sources=DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE&pageSize=10`, (r) => r.people || []],
  ];
  const settled = await Promise.allSettled(lookups.map(([, url]) => gfetch(url)));
  const people = [];
  const seen = new Set();
  const failures = [];
  settled.forEach((outcome, i) => {
    const [source, , pick] = lookups[i];
    if (outcome.status === 'rejected') return failures.push(`${source}: ${outcome.reason.message}`);
    for (const person of pick(outcome.value)) {
      const view = personView(person, source);
      const key = view.emails[0]?.toLowerCase() ?? `${view.name}|${view.phones[0]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      people.push(view);
    }
  });
  // One source being unavailable (e.g. no Workspace directory) must not hide the others.
  if (failures.length === lookups.length) throw new Error(failures[0]);
  return { people, unavailable: failures.length ? failures : undefined };
}

// --- Tasks -----------------------------------------------------------------

const taskView = (t) => ({ id: t.id, title: t.title, notes: t.notes, due: t.due?.slice(0, 10), done: t.status === 'completed' });

export async function tasksList({ include_done: includeDone } = {}) {
  const params = new URLSearchParams({ maxResults: '100', showCompleted: String(Boolean(includeDone)), showHidden: String(Boolean(includeDone)) });
  return ((await gfetch(`${TASKS}?${params}`)).items || []).map(taskView);
}

export async function tasksAdd({ title, notes, due }) {
  // Google Tasks stores a date only; the time part is ignored.
  return taskView(await gfetch(TASKS, { method: 'POST', body: { title, notes, due: due ? `${String(due).slice(0, 10)}T00:00:00.000Z` : undefined } }));
}

export async function tasksComplete({ task_id: taskId }) {
  return taskView(await gfetch(`${TASKS}/${id(taskId)}`, { method: 'PATCH', body: { status: 'completed' } }));
}
