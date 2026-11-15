import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

mkdirSync(config.dataDir, { recursive: true });

export const db = new DatabaseSync(path.join(config.dataDir, 'kira.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, revoked_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS pair_codes (
    code_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, used_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL, last_seen INTEGER, revoked_at INTEGER,
    platform TEXT, host TEXT
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, content TEXT NOT NULL,
    channel TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY, tool TEXT NOT NULL, args TEXT NOT NULL, summary TEXT NOT NULL,
    status TEXT NOT NULL, result TEXT, created_at INTEGER NOT NULL, decided_at INTEGER,
    decided_by TEXT
  );
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, instruction TEXT NOT NULL, status TEXT NOT NULL, node_id TEXT,
    output TEXT NOT NULL DEFAULT '', result TEXT, approval_id TEXT, target_node TEXT,
    created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS task_shots (
    task_id TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL, at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS push_subs (
    endpoint TEXT PRIMARY KEY, sub TEXT NOT NULL, device_id TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL,
    action TEXT NOT NULL, detail TEXT NOT NULL
  );

  -- The journal: what Kira observed, decided and was told, searchable by meaning-bearing words.
  CREATE TABLE IF NOT EXISTS journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, project_id TEXT,
    title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', importance INTEGER NOT NULL DEFAULT 5, source TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS journal_at ON journal (at DESC);
  CREATE VIRTUAL TABLE IF NOT EXISTS journal_fts USING fts5(title, body, content='journal', content_rowid='id', tokenize='porter unicode61');
  CREATE TRIGGER IF NOT EXISTS journal_ai AFTER INSERT ON journal BEGIN
    INSERT INTO journal_fts (rowid, title, body) VALUES (new.id, new.title, new.body);
  END;
  CREATE TRIGGER IF NOT EXISTS journal_ad AFTER DELETE ON journal BEGIN
    INSERT INTO journal_fts (journal_fts, rowid, title, body) VALUES ('delete', old.id, old.title, old.body);
  END;
  CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(text, content='memories', content_rowid='id', tokenize='porter unicode61');
  CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts (rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts (memories_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;

  -- Repositories Kira keeps an eye on. They live on the owner's computers; each computer reports its own.
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, node_id TEXT NOT NULL, path TEXT NOT NULL,
    goal TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active', cadence_days INTEGER NOT NULL DEFAULT 7,
    created_at INTEGER NOT NULL, UNIQUE (node_id, path)
  );
  CREATE TABLE IF NOT EXISTS project_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, at INTEGER NOT NULL,
    branch TEXT, head TEXT, last_commit_at INTEGER, last_commit_subject TEXT, commits_7d INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS project_snapshots_project ON project_snapshots (project_id, at DESC);

  -- People Kira has learned about from what the owner says.
  CREATE TABLE IF NOT EXISTS people (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    relationship TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
    first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, mentions INTEGER NOT NULL DEFAULT 1
  );
`);
// Memories predate their index; rebuilding is cheap at this size and keeps the index self-healing.
db.exec("INSERT INTO memories_fts (memories_fts) VALUES ('rebuild')");

// Columns added after the first release; existing databases gain them here.
function ensureColumn(table, column, definition) {
  const exists = db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
ensureColumn('tasks', 'meeting_link', 'TEXT'); // set when the task is "attend this meeting", not an omp job
ensureColumn('tasks', 'meeting_mode', 'TEXT'); // assistant | stand_in | listen_only
ensureColumn('tasks', 'meeting_brief', 'TEXT'); // what the owner told Kira she may say there
ensureColumn('tasks', 'meeting_profile', 'INTEGER NOT NULL DEFAULT 0'); // owner released their profile for it
ensureColumn('tasks', 'meeting_admit', 'INTEGER NOT NULL DEFAULT 0'); // she may let in people who ask to join
ensureColumn('memories', 'source', "TEXT NOT NULL DEFAULT 'told'"); // told (owner asked her to remember) | learned (she picked it up)

export const now = () => Date.now();

const kvGetStmt = db.prepare('SELECT value FROM kv WHERE key = ?');
const kvSetStmt = db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
const kvDelStmt = db.prepare('DELETE FROM kv WHERE key = ?');
export const kvGet = (key) => kvGetStmt.get(key)?.value ?? null;
export const kvSet = (key, value) => void kvSetStmt.run(key, value);
export const kvDel = (key) => void kvDelStmt.run(key);

const auditStmt = db.prepare('INSERT INTO audit (at, actor, action, detail) VALUES (?, ?, ?, ?)');
/** Append-only record of everything Kira or a device did. */
export function audit(actor, action, detail = {}) {
  auditStmt.run(now(), actor, action, JSON.stringify(detail));
}

export function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
