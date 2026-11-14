// Tools for Google Drive, Docs, Sheets, Slides, Contacts and Tasks.
// Same contract as tools.js: `gated` calls wait for the owner's approval,
// `untrusted` results may contain text written by other people.
//
// Gating rule: reading, and creating something new and private, runs straight
// away. Changing a file that already exists, or sharing one, needs approval.
import * as ws from './workspace.js';

const str = (description) => ({ type: 'string', description });
// Rejects a malformed table before an approval card is built from it.
const needsRows = (key) => (args) => {
  if (!Array.isArray(args[key]) || !args[key].length || !args[key].every(Array.isArray)) throw new Error(`${key} must be a list of rows, each row a list of cell values`);
};
const rowsOf = (description) => ({
  type: 'array',
  description,
  items: { type: 'array', description: 'One row', items: { type: 'string', description: 'One cell value' } },
});

const preview = (rows) =>
  rows
    .slice(0, 12)
    .map((row) => row.join(' | '))
    .join('\n') + (rows.length > 12 ? `\n… ${rows.length - 12} more rows` : '');

export const WORKSPACE_TOOLS = [
  {
    name: 'drive_search',
    description: 'Find files in the owner\'s Google Drive by name or content. With no query, lists the most recently changed files.',
    parameters: {
      type: 'object',
      properties: {
        query: str('Words to look for in file names and contents'),
        type: str('Limit to one kind: doc, sheet, slides, folder or pdf'),
        max: { type: 'integer', description: 'Max results, 1-25' },
      },
    },
    untrusted: true,
    run: ws.driveSearch,
  },
  {
    name: 'drive_read',
    description: 'Read a Drive file as text: Google Docs and Slides in full, the first sheet of a spreadsheet, and plain-text files.',
    parameters: { type: 'object', properties: { file_id: str('File id from drive_search') }, required: ['file_id'] },
    untrusted: true,
    run: ws.driveRead,
  },
  {
    name: 'drive_share',
    description: 'Share a Drive file with someone by email. Requires the owner\'s approval.',
    parameters: {
      type: 'object',
      properties: {
        file_id: str('File id'),
        file_name: str('File name, shown to the owner on the approval card'),
        email: str('Who to share with'),
        role: str('reader, commenter or writer (default reader)'),
      },
      required: ['file_id', 'file_name', 'email'],
    },
    gated: true,
    summarize: (a) => `Share "${a.file_name}" with ${a.email}\nAccess: ${a.role || 'reader'}\n(file ${a.file_id})`,
    run: ws.driveShare,
  },
  {
    name: 'docs_create',
    description: 'Create a new Google Doc, private to the owner, optionally with text in it. Returns its link.',
    parameters: { type: 'object', properties: { title: str('Document title'), content: str('Plain-text body') }, required: ['title'] },
    run: ws.docsCreate,
  },
  {
    name: 'docs_append',
    description: 'Add text to the end of an existing Google Doc. Requires the owner\'s approval.',
    parameters: {
      type: 'object',
      properties: { document_id: str('Document id'), document_name: str('Document name, shown on the approval card'), text: str('Text to add') },
      required: ['document_id', 'document_name', 'text'],
    },
    gated: true,
    summarize: (a) => `Add to the end of "${a.document_name}"\n\n${a.text}`,
    run: ws.docsAppend,
  },
  {
    name: 'docs_replace',
    description: 'Replace every exact occurrence of a phrase in an existing Google Doc. Requires the owner\'s approval.',
    parameters: {
      type: 'object',
      properties: {
        document_id: str('Document id'),
        document_name: str('Document name, shown on the approval card'),
        find: str('Exact text to find (case-sensitive)'),
        replace: str('Text to put in its place'),
      },
      required: ['document_id', 'document_name', 'find', 'replace'],
    },
    gated: true,
    summarize: (a) => `Edit "${a.document_name}"\nReplace: ${a.find}\nWith: ${a.replace}`,
    run: ws.docsReplace,
  },
  {
    name: 'sheets_read',
    description: 'Read a Google Sheet. With no range: the list of sheets and the top of the first one. With a range in A1 notation (e.g. "Q3!A1:F40"): exactly those cells.',
    parameters: { type: 'object', properties: { spreadsheet_id: str('Spreadsheet id'), range: str('A1 range, optionally prefixed with the sheet name') }, required: ['spreadsheet_id'] },
    untrusted: true,
    run: ws.sheetsRead,
  },
  {
    name: 'sheets_create',
    description: 'Create a new Google Sheet, private to the owner, optionally filled with rows. Returns its link.',
    parameters: { type: 'object', properties: { title: str('Spreadsheet title'), rows: rowsOf('Rows to put in, first row usually the headers') }, required: ['title'] },
    run: ws.sheetsCreate,
  },
  {
    name: 'sheets_append',
    description: 'Add rows below the existing data of a Google Sheet. Requires the owner\'s approval.',
    parameters: {
      type: 'object',
      properties: {
        spreadsheet_id: str('Spreadsheet id'),
        spreadsheet_name: str('Spreadsheet name, shown on the approval card'),
        sheet: str('Sheet (tab) name; omit for the first sheet'),
        rows: rowsOf('Rows to add'),
      },
      required: ['spreadsheet_id', 'spreadsheet_name', 'rows'],
    },
    gated: true,
    check: needsRows('rows'),
    summarize: (a) => `Add ${a.rows.length} row(s) to "${a.spreadsheet_name}"${a.sheet ? ` (${a.sheet})` : ''}\n\n${preview(a.rows)}`,
    run: ws.sheetsAppend,
  },
  {
    name: 'sheets_write',
    description: 'Overwrite a range of cells in a Google Sheet. Values starting with "=" are formulas. Requires the owner\'s approval.',
    parameters: {
      type: 'object',
      properties: {
        spreadsheet_id: str('Spreadsheet id'),
        spreadsheet_name: str('Spreadsheet name, shown on the approval card'),
        range: str('A1 range to overwrite, optionally prefixed with the sheet name'),
        values: rowsOf('New cell values, row by row'),
      },
      required: ['spreadsheet_id', 'spreadsheet_name', 'range', 'values'],
    },
    gated: true,
    check: needsRows('values'),
    summarize: (a) => `Overwrite ${a.range} in "${a.spreadsheet_name}"\n\n${preview(a.values)}`,
    run: ws.sheetsWrite,
  },
  {
    name: 'slides_create',
    description: 'Create a new Google Slides deck, private to the owner, with a title and bullet text on each slide. Returns its link.',
    parameters: {
      type: 'object',
      properties: {
        title: str('Deck title'),
        slides: {
          type: 'array',
          description: 'The slides, in order',
          items: {
            type: 'object',
            description: 'One slide',
            properties: { title: str('Slide title'), body: str('Slide text; one bullet per line') },
            required: ['title'],
          },
        },
      },
      required: ['title', 'slides'],
    },
    run: ws.slidesCreate,
  },
  {
    name: 'forms_create',
    description: 'Create a new Google Form with its questions, ready to be filled in. Returns the link to fill it and the link to edit it. To add editors, follow with drive_share (role writer) using the form id.',
    parameters: {
      type: 'object',
      properties: {
        title: str('Form title'),
        description: str('Text shown under the title'),
        questions: {
          type: 'array',
          description: 'The questions, in order',
          items: {
            type: 'object',
            description: 'One question',
            properties: {
              title: str('The question'),
              type: str('short_answer (default), paragraph, dropdown, multiple_choice, checkboxes, date or time'),
              options: { type: 'array', items: { type: 'string' }, description: 'Choices, for dropdown, multiple_choice and checkboxes' },
              required: { type: 'boolean', description: 'Whether an answer is mandatory' },
            },
            required: ['title'],
          },
        },
      },
      required: ['title', 'questions'],
    },
    run: ws.formsCreate,
  },
  {
    name: 'forms_responses',
    description: 'Read the answers submitted to a Google Form, newest first.',
    parameters: { type: 'object', properties: { form_id: str('Form id'), max: { type: 'integer', description: 'Max responses, 1-200' } }, required: ['form_id'] },
    untrusted: true,
    run: ws.formsResponses,
  },
  {
    name: 'contacts_search',
    description: 'Look up a person\'s email or phone in the owner\'s contacts, the people they have emailed, and the company directory.',
    parameters: { type: 'object', properties: { query: str('Name, or part of a name or email') }, required: ['query'] },
    untrusted: true,
    run: ws.contactsSearch,
  },
  {
    name: 'tasks_list',
    description: 'The owner\'s Google Tasks to-do list.',
    parameters: { type: 'object', properties: { include_done: { type: 'boolean', description: 'Also list completed tasks' } } },
    run: ws.tasksList,
  },
  {
    name: 'tasks_add',
    description: 'Add an item to the owner\'s Google Tasks to-do list.',
    parameters: { type: 'object', properties: { title: str('What to do'), notes: str('Details'), due: str('Due date, YYYY-MM-DD') }, required: ['title'] },
    run: ws.tasksAdd,
  },
  {
    name: 'tasks_complete',
    description: 'Mark a Google Tasks item as done.',
    parameters: { type: 'object', properties: { task_id: str('Task id from tasks_list') }, required: ['task_id'] },
    run: ws.tasksComplete,
  },
];
