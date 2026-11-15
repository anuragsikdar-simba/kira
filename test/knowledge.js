// Learning and knowledge, against a real SQLite file in a temp directory.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'kira-knowledge-'));
process.env.KIRA_SECRET = 'x'.repeat(40);
process.env.KIRA_DATA_DIR = dir;

const { db, now } = await import('../server/db.js');
const { createLearner, learnFrom, parseExtraction } = await import('../server/learn.js');
const { dailyBrief, ingestProjects, journalAdd, listProjects, recall, updateProject } = await import('../server/knowledge.js');

const DAY = 86_400_000;
const rows = (sql) => db.prepare(sql).all().map((row) => ({ ...row }));
const memories = () => rows('SELECT text, source FROM memories ORDER BY id');
const people = () => rows('SELECT * FROM people ORDER BY id');
const reply = (data) => async () => JSON.stringify(data);

try {
  // --- learning: what is kept ----------------------------------------------
  assert.deepEqual(parseExtraction('```json\n{"memories":["Prefers morning meetings"],"people":[]}\n```').memories, ['Prefers morning meetings'], 'a fenced reply is read');
  assert.deepEqual(parseExtraction('I could not find anything.'), { memories: [], people: [] }, 'prose is not mistaken for facts');
  const secrets = parseExtraction(JSON.stringify({
    memories: ['The owner\'s bank password is hunter2', 'Card number 4111111111111111 is the work card', 'Likes oat milk in coffee'],
    people: [{ name: 'Anna', relationship: 'sister', note: 'her api key is abc' }],
  }));
  assert.deepEqual(secrets.memories, ['Likes oat milk in coffee'], 'secrets are never stored');
  assert.deepEqual(secrets.people, [], 'a person entry carrying a secret is dropped whole');

  // --- learning: a pass ----------------------------------------------------
  let sent;
  const first = await learnFrom(
    [{ role: 'user', text: 'My sister Anna runs the Pune office, and I always take calls before 11.' }, { role: 'assistant', text: 'Noted.' }],
    async (messages) => ((sent = messages), JSON.stringify({ memories: ['Takes calls before 11 am'], people: [{ name: 'Anna', relationship: 'sister', note: 'Runs the Pune office' }] })),
  );
  assert.deepEqual(first, { memories: 1, people: 1 });
  assert.deepEqual(memories(), [{ text: 'Takes calls before 11 am', source: 'learned' }], 'learned facts are marked as learned');
  assert.match(sent[1].content, /OWNER: My sister Anna/, 'the owner\'s words are the source');

  await learnFrom([{ role: 'user', text: 'Anna called again.' }], reply({ memories: ['takes calls before 11 am!'], people: [{ name: 'anna', relationship: '', note: 'Moving to Mumbai in March' }] }));
  assert.equal(memories().length, 1, 'a reworded repeat is not stored twice');
  assert.equal(people().length, 1, 'a name matches regardless of case');
  assert.equal(people()[0].mentions, 2);
  assert.equal(people()[0].relationship, 'sister', 'what was known is not overwritten by an empty field');
  assert.match(people()[0].notes, /Runs the Pune office.*Moving to Mumbai/, 'new notes are added to old ones');

  let asked = 0;
  await learnFrom([{ role: 'assistant', text: 'Anything else?' }], async () => (asked++, '{}'));
  assert.equal(asked, 0, 'the assistant talking to itself costs no model call');
  await learnFrom([{ role: 'user', text: 'hello again' }], async (messages) => ((sent = messages), '{}'));
  assert.match(sent[1].content, /Takes calls before 11 am/, 'the model is shown what is already known, to avoid repeats');

  // --- learning: the background scheduler ----------------------------------
  const calls = [];
  const learner = createLearner(async (messages) => (calls.push(messages), JSON.stringify({ memories: ['Reviews contracts on Fridays'], people: [] })), { delay: 60_000 });
  learner.note('user', 'I review contracts on Fridays.');
  learner.note('assistant', 'Good to know.');
  assert.equal(calls.length, 0, 'nothing runs while the owner is still talking');
  await learner.flush();
  assert.equal(calls.length, 1, 'one pass covers the whole exchange');
  assert.ok(memories().some((m) => m.text === 'Reviews contracts on Fridays'));
  const failing = createLearner(async () => { throw new Error('upstream down'); }, { delay: 60_000 });
  failing.note('user', 'Something worth keeping.');
  await failing.flush(); // must resolve: a failed pass never breaks the conversation
  const off = createLearner(async () => assert.fail('learning is switched off'), { delay: 0, enabled: () => false });
  off.note('user', 'private');
  await off.flush();

  // --- recall ----------------------------------------------------------------
  journalAdd({ kind: 'task', title: 'Computer task finished: deploy the staging server', body: 'Deployed build 41 to staging.', importance: 5 });
  journalAdd({ kind: 'decision', title: 'Chose Postgres over MySQL for the billing service', importance: 8 });
  const deploys = recall('deploying staging');
  assert.ok(deploys.some((hit) => hit.source === 'journal' && /staging server/.test(hit.text)), 'stemming finds "deploy" from "deploying"');
  assert.ok(recall('Anna').some((hit) => hit.source === 'person' && /Pune/.test(hit.text)), 'people are found by name');
  assert.ok(recall('contracts').some((hit) => hit.source === 'memory'), 'memories are found');
  assert.deepEqual(recall('the and please'), [], 'a query of filler words finds nothing instead of everything');
  db.prepare('DELETE FROM memories WHERE text = ?').run('Reviews contracts on Fridays');
  assert.deepEqual(recall('contracts'), [], 'a forgotten memory is gone from recall');

  // --- projects --------------------------------------------------------------
  const repo = (over = {}) => ({ path: '/work/billing', name: 'billing', branch: 'main', head: 'aaa111', lastCommitAt: now() - 2 * DAY, lastCommitSubject: 'Add invoice export', commits7d: 4, dirty: 0, ...over });
  ingestProjects('node1', [repo(), { path: 5 }, null, { name: 'no path' }]);
  assert.equal(listProjects().length, 1, 'junk entries in a report are ignored');
  assert.ok(recall('watching billing').some((hit) => /Now watching billing/.test(hit.text)), 'a new project is announced in the journal');
  ingestProjects('node1', [repo()]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_snapshots').get().n, 1, 'an unchanged report does not grow the history');
  ingestProjects('node1', [repo({ head: 'bbb222', lastCommitSubject: 'Fix rounding in totals', commits7d: 5 })]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM project_snapshots').get().n, 2);
  assert.ok(recall('rounding totals').some((hit) => hit.kind === 'commit'), 'new commits are journalled');

  assert.equal(listProjects()[0].stale, false, 'recent work is not stale');
  ingestProjects('node1', [repo({ head: 'bbb222', lastCommitAt: now() - 10 * DAY, commits7d: 0 })]);
  assert.equal(listProjects()[0].stale, true, 'ten quiet days against a seven-day rhythm is stale');
  ingestProjects('node1', [repo({ head: 'bbb222', lastCommitAt: now() - 10 * DAY, commits7d: 0, dirty: 3 })]);
  assert.equal(listProjects()[0].stale, false, 'work waiting uncommitted means it is not abandoned');
  ingestProjects('node1', [repo({ head: 'bbb222', lastCommitAt: now() - 10 * DAY, commits7d: 0, dirty: 0 })]);

  assert.throws(() => updateProject('billing', { status: 'finished' }), /Status must be one of/);
  assert.throws(() => updateProject('billing', { cadence_days: 0 }), /whole number/);
  assert.throws(() => updateProject('nope', { goal: 'x' }), /No project "nope"/);

  // --- daily brief -----------------------------------------------------------
  db.prepare("INSERT INTO approvals (id, tool, args, summary, status, created_at) VALUES ('a1', 'gmail_send', '{}', 'Send email\nTo: raj@example.com', 'pending', ?)").run(now());
  db.prepare("INSERT INTO tasks (id, instruction, status, result, created_at, finished_at) VALUES ('t1', 'Renew the domain', 'failed', 'Card declined', ?, ?)").run(now(), now());
  let brief = dailyBrief();
  const next = brief.worthDoingNext.join('\n');
  assert.match(next, /1 approval waiting.*raj@example\.com/s, 'pending approvals are the first thing to do');
  assert.match(next, /Computer task t1 failed.*Renew the domain/s, 'a failed task is flagged');
  assert.match(next, /"billing" has no goal yet/, 'a project with no goal is flagged');
  assert.match(next, /"billing".*no commits for 10 days/s, 'a quiet project is flagged');
  updateProject('billing', { goal: 'Invoices export to Tally' });
  brief = dailyBrief();
  assert.doesNotMatch(brief.worthDoingNext.join('\n'), /no goal yet/, 'setting a goal clears the nag');
  assert.match(brief.worthDoingNext.join('\n'), /goal: Invoices export to Tally/, 'a quiet project is described by its goal');
  updateProject('billing', { status: 'done' });
  assert.deepEqual(dailyBrief().projects, [], 'a finished project is no longer watched');
  assert.ok(recall('billing marked done').some((hit) => hit.kind === 'milestone'), 'finishing a project is a milestone in the journal');

  console.log('ok    learning, recall, projects and the daily brief');
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
