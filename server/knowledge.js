// What Kira knows and keeps an eye on: a searchable journal, recall across the
// journal, memories and people, the projects the owner's computers report, and a
// daily brief built from all of it. Ported in spirit from the original Kira's
// "second brain", reshaped for this architecture: repositories live on the
// owner's computers, so each computer scans its own and reports here.
import { db, now, transaction } from './db.js';

const DAY = 86_400_000;
const PROJECT_STATUSES = ['active', 'paused', 'done', 'archived'];
const STOP = new Set(['the', 'and', 'for', 'are', 'but', 'not', 'you', 'your', 'with', 'this', 'that', 'what', 'when', 'where', 'who', 'how', 'was', 'were', 'has', 'have', 'had', 'did', 'does', 'can', 'could', 'would', 'should', 'about', 'from', 'into', 'any', 'all', 'tell', 'please', 'kira']);

// --- Journal ---------------------------------------------------------------

/** Records something observed, decided or learned. Importance 1-10: recall prefers higher. */
export function journalAdd({ kind, title, body = '', projectId = null, importance = 5, source = 'kira' }) {
  const { lastInsertRowid } = db
    .prepare('INSERT INTO journal (at, kind, project_id, title, body, importance, source) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(now(), String(kind).slice(0, 30), projectId, String(title).slice(0, 200), String(body).slice(0, 4000), Math.min(10, Math.max(1, Math.round(importance))), String(source).slice(0, 40));
  return Number(lastInsertRowid);
}

// --- Recall ----------------------------------------------------------------

export const searchTerms = (query) => [...new Set(String(query ?? '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])].filter((t) => !STOP.has(t)).slice(0, 8);

/**
 * Searches the journal, memories and people at once. Each source ranks its own
 * hits (BM25 scores are not comparable across tables), then the lists are merged
 * by rank, with authored and important things ahead of machine observations.
 */
export function recall(query, limit = 8) {
  const terms = searchTerms(query);
  if (!terms.length) return [];
  const match = terms.map((t) => `"${t}"*`).join(' OR ');

  const memories = db
    .prepare('SELECT m.id, m.text, m.created_at, m.source FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid WHERE memories_fts MATCH ? ORDER BY bm25(memories_fts) LIMIT 20')
    .all(match)
    .map((m) => ({ weight: 1.2, hit: { source: 'memory', id: m.id, text: m.text, when: m.created_at, learned: m.source === 'learned' } }));

  const journal = db
    .prepare('SELECT j.* FROM journal_fts JOIN journal j ON j.id = journal_fts.rowid WHERE journal_fts MATCH ? ORDER BY bm25(journal_fts, 3.0, 1.0) LIMIT 20')
    .all(match)
    .map((j) => ({ weight: 0.5 + j.importance / 10, hit: { source: 'journal', id: j.id, kind: j.kind, project: j.project_id, text: j.body ? `${j.title} — ${j.body.slice(0, 400)}` : j.title, when: j.at } }));

  const people = db
    .prepare('SELECT * FROM people')
    .all()
    .map((p) => ({ p, matched: terms.filter((t) => `${p.name} ${p.relationship} ${p.notes}`.toLowerCase().includes(t)).length }))
    .filter(({ matched }) => matched)
    .sort((a, b) => b.matched - a.matched || b.p.last_seen - a.p.last_seen)
    .slice(0, 10)
    .map(({ p }) => ({ weight: 1.1, hit: { source: 'person', id: p.id, text: `${p.name}${p.relationship ? ` (${p.relationship})` : ''}${p.notes ? `: ${p.notes}` : ''}`, when: p.last_seen } }));

  const scored = [];
  for (const list of [memories, journal, people]) list.forEach(({ weight, hit }, position) => scored.push({ score: weight / (1 + position), hit }));
  return scored.sort((a, b) => b.score - a.score).slice(0, limit).map(({ hit }) => ({ ...hit, when: new Date(hit.when).toISOString() }));
}

/** Recall lines for the system prompt of one turn, leaving out memories the prompt already lists. */
export function relevantLines(query, skipMemoryIds = new Set(), limit = 5) {
  return recall(query, limit + skipMemoryIds.size)
    .filter((hit) => !(hit.source === 'memory' && skipMemoryIds.has(hit.id)))
    .slice(0, limit)
    .map((hit) => `- (${hit.source}${hit.kind ? `/${hit.kind}` : ''}) ${hit.text.slice(0, 300)}`);
}

/** The people Kira knows, most recently mentioned first, as prompt lines. */
export function peopleLines(limit = 25) {
  return db
    .prepare('SELECT name, relationship, notes FROM people ORDER BY last_seen DESC LIMIT ?')
    .all(limit)
    .map((p) => `- ${p.name}${p.relationship ? ` (${p.relationship})` : ''}${p.notes ? `: ${p.notes.slice(0, 200)}` : ''}`);
}

// --- Projects --------------------------------------------------------------

const slug = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project';

function uniqueId(name) {
  const base = slug(name);
  let id = base;
  for (let n = 2; db.prepare('SELECT 1 FROM projects WHERE id = ?').get(id); n++) id = `${base}-${n}`;
  return id;
}

const int = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Math.round(Number(value))) : 0);
const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : null);

/**
 * Takes what one computer reports about its repositories. A new repository becomes
 * a project; a moved HEAD is journalled. An unchanged report only refreshes the
 * time of the last snapshot, so reporting every few minutes does not grow the table.
 */
export function ingestProjects(nodeId, repos) {
  if (!Array.isArray(repos)) return;
  transaction(() => {
    for (const repo of repos.slice(0, 50)) {
      const repoPath = text(repo?.path, 500);
      const name = text(repo?.name, 80);
      if (!repoPath || !name) continue;
      let project = db.prepare('SELECT * FROM projects WHERE node_id = ? AND path = ?').get(nodeId, repoPath);
      if (!project) {
        const id = uniqueId(name);
        db.prepare('INSERT INTO projects (id, name, node_id, path, created_at) VALUES (?, ?, ?, ?, ?)').run(id, name, nodeId, repoPath, now());
        project = { id, name };
        journalAdd({ kind: 'note', title: `Now watching ${name}`, body: `Repository at ${repoPath}. Its goal is not set yet.`, projectId: id, importance: 4, source: 'watcher' });
      }
      const snap = {
        branch: text(repo.branch, 100),
        head: text(repo.head, 64),
        lastCommitAt: Number.isFinite(Number(repo.lastCommitAt)) && repo.lastCommitAt ? Number(repo.lastCommitAt) : null,
        subject: text(repo.lastCommitSubject, 300),
        commits7d: int(repo.commits7d),
        dirty: int(repo.dirty),
      };
      const previous = db.prepare('SELECT * FROM project_snapshots WHERE project_id = ? ORDER BY id DESC LIMIT 1').get(project.id);
      const unchanged = previous && previous.head === snap.head && previous.dirty === snap.dirty && previous.branch === snap.branch && previous.commits_7d === snap.commits7d;
      if (unchanged) {
        db.prepare('UPDATE project_snapshots SET at = ? WHERE id = ?').run(now(), previous.id);
        continue;
      }
      db.prepare('INSERT INTO project_snapshots (project_id, at, branch, head, last_commit_at, last_commit_subject, commits_7d, dirty) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(project.id, now(), snap.branch, snap.head, snap.lastCommitAt, snap.subject, snap.commits7d, snap.dirty);
      if (previous?.head && snap.head && previous.head !== snap.head) {
        journalAdd({ kind: 'commit', title: `${name}: ${snap.subject || 'new commit'}`, body: `${snap.commits7d} commits in the last 7 days on ${snap.branch || 'an unknown branch'}.`, projectId: project.id, importance: 4, source: 'watcher' });
      }
      db.prepare('DELETE FROM project_snapshots WHERE project_id = ? AND id NOT IN (SELECT id FROM project_snapshots WHERE project_id = ? ORDER BY id DESC LIMIT 100)').run(project.id, project.id);
    }
  });
}

export function listProjects() {
  const rows = db
    .prepare(
      `SELECT p.*, n.name AS computer, s.at AS reported_at, s.branch, s.last_commit_at, s.last_commit_subject, s.commits_7d, s.dirty
       FROM projects p
       LEFT JOIN nodes n ON n.id = p.node_id
       LEFT JOIN project_snapshots s ON s.id = (SELECT MAX(id) FROM project_snapshots WHERE project_id = p.id)
       ORDER BY p.created_at`,
    )
    .all();
  return rows.map((p) => {
    const daysQuiet = p.last_commit_at ? Math.floor((now() - p.last_commit_at) / DAY) : null;
    return {
      id: p.id,
      name: p.name,
      computer: p.computer,
      path: p.path,
      goal: p.goal,
      status: p.status,
      cadenceDays: p.cadence_days,
      branch: p.branch,
      lastCommit: p.last_commit_subject,
      daysSinceCommit: daysQuiet,
      commitsLast7d: p.commits_7d ?? 0,
      uncommittedFiles: p.dirty ?? 0,
      // Quiet for longer than expected and nothing waiting uncommitted: work has stopped, not paused mid-edit.
      stale: p.status === 'active' && daysQuiet !== null && daysQuiet > p.cadence_days && !p.dirty,
    };
  });
}

/** Sets what a project is for and how it should be treated. Throws on an unknown project or bad value. */
export function updateProject(id, { name, goal, status, cadence_days: cadence } = {}) {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!project) throw new Error(`No project "${id}". Known projects: ${db.prepare('SELECT id FROM projects').all().map((p) => p.id).join(', ') || 'none'}`);
  if (status !== undefined && !PROJECT_STATUSES.includes(status)) throw new Error(`Status must be one of: ${PROJECT_STATUSES.join(', ')}`);
  if (cadence !== undefined && !(Number.isInteger(cadence) && cadence >= 1 && cadence <= 365)) throw new Error('cadence_days must be a whole number from 1 to 365');
  db.prepare('UPDATE projects SET name = ?, goal = ?, status = ?, cadence_days = ? WHERE id = ?').run(
    name ? String(name).slice(0, 80) : project.name,
    goal !== undefined ? String(goal).slice(0, 500) : project.goal,
    status ?? project.status,
    cadence ?? project.cadence_days,
    id,
  );
  if (status && status !== project.status) {
    journalAdd({ kind: status === 'done' ? 'milestone' : 'decision', title: `${project.name} marked ${status}`, projectId: id, importance: status === 'done' ? 8 : 6 });
  }
  return listProjects().find((p) => p.id === id);
}

// --- Daily brief -----------------------------------------------------------

/**
 * What changed in the last day and what is worth doing next, built from data
 * rather than written by a model, so it is cheap and cannot invent. The model
 * phrases it for the owner.
 */
export function dailyBrief() {
  const since = now() - DAY;
  const projects = listProjects().filter((p) => p.status === 'active');
  const finished = db.prepare("SELECT id, status, instruction, result FROM tasks WHERE finished_at >= ? AND status IN ('done', 'failed') AND meeting_link IS NULL ORDER BY finished_at DESC LIMIT 10").all(since);
  const open = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status IN ('queued', 'running')").get().n;
  const approvals = db.prepare("SELECT id, summary FROM approvals WHERE status = 'pending' ORDER BY created_at").all();
  const events = db.prepare("SELECT at, kind, title, project_id FROM journal WHERE at >= ? AND kind != 'commit' ORDER BY importance DESC, at DESC LIMIT 12").all(since);
  const commits = db.prepare("SELECT project_id, COUNT(*) AS n FROM journal WHERE at >= ? AND kind = 'commit' GROUP BY project_id").all(since);

  const next = [];
  if (approvals.length) next.push(`${approvals.length} approval${approvals.length === 1 ? '' : 's'} waiting for the owner: ${approvals.map((a) => a.summary.split('\n').filter(Boolean).slice(0, 2).join(' ')).join('; ').slice(0, 300)}`);
  for (const t of finished.filter((task) => task.status === 'failed')) next.push(`Computer task ${t.id} failed (${t.instruction.split('\n')[0].slice(0, 80)}). Offer to retry or look into it.`);
  for (const p of projects.filter((project) => !project.goal)) next.push(`Project "${p.name}" has no goal yet. Ask the owner what finished looks like, then set it with project_update.`);
  for (const p of projects.filter((project) => project.stale)) next.push(`Project "${p.name}"${p.goal ? ` (goal: ${p.goal})` : ''} has had no commits for ${p.daysSinceCommit} days, past its ${p.cadenceDays}-day rhythm. Ask whether to pick it up or pause it.`);

  return {
    generatedAt: new Date().toISOString(),
    lastDay: {
      tasksFinished: finished.map((t) => ({ id: t.id, status: t.status, instruction: t.instruction.slice(0, 120), result: (t.result || '').slice(0, 300) })),
      commitsByProject: commits.map((c) => ({ project: c.project_id, commits: c.n })),
      notable: events.map((e) => ({ when: new Date(e.at).toISOString(), kind: e.kind, title: e.title })),
    },
    now: { tasksOpen: open, approvalsPending: approvals.length },
    projects: projects.map((p) => ({ id: p.id, name: p.name, goal: p.goal || null, daysSinceCommit: p.daysSinceCommit, commitsLast7d: p.commitsLast7d, uncommittedFiles: p.uncommittedFiles, stale: p.stale })),
    worthDoingNext: next,
  };
}
