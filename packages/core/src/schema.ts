import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Bump when the schema or the normalizer changes; the index is then rebuilt. */
export const SCHEMA_VERSION = 5;

const DDL = `
CREATE TABLE files (
  id          INTEGER PRIMARY KEY,
  path        TEXT NOT NULL UNIQUE,
  session_id  TEXT NOT NULL,
  agent_id    TEXT,
  size        INTEGER NOT NULL DEFAULT 0,
  mtime_ms    INTEGER NOT NULL DEFAULT 0,
  byte_offset INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE sessions (
  id            TEXT PRIMARY KEY,
  project_dir   TEXT NOT NULL,
  cwd           TEXT,
  git_branch    TEXT,
  cc_version    TEXT,
  ai_title      TEXT,
  custom_title  TEXT,
  first_prompt  TEXT,
  started_at    INTEGER,
  ended_at      INTEGER,
  event_count   INTEGER NOT NULL DEFAULT 0,
  prompt_count  INTEGER NOT NULL DEFAULT 0,
  tool_count    INTEGER NOT NULL DEFAULT 0,
  error_count   INTEGER NOT NULL DEFAULT 0,
  agent_count   INTEGER NOT NULL DEFAULT 0,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL,
  cost_estimated INTEGER NOT NULL DEFAULT 0,
  lines_added   INTEGER,
  lines_removed INTEGER
);
CREATE INDEX sessions_by_end ON sessions(ended_at);

CREATE TABLE agents (
  session_id  TEXT NOT NULL,
  agent_id    TEXT NOT NULL,
  agent_type  TEXT,
  description TEXT,
  tool_use_id TEXT,
  PRIMARY KEY (session_id, agent_id)
);

CREATE TABLE events (
  id           INTEGER PRIMARY KEY,
  session_id   TEXT NOT NULL,
  file_id      INTEGER NOT NULL,
  agent_id     TEXT,
  ts           INTEGER NOT NULL,
  kind         TEXT NOT NULL,
  subtype      TEXT,
  uuid         TEXT,
  parent_uuid  TEXT,
  block_index  INTEGER NOT NULL,
  tool_use_id  TEXT,
  tool_name    TEXT,
  is_error     INTEGER NOT NULL DEFAULT 0,
  flags        TEXT NOT NULL DEFAULT '',
  preview      TEXT NOT NULL,
  text         TEXT NOT NULL DEFAULT '',
  text_len     INTEGER NOT NULL DEFAULT 0,
  byte_offset  INTEGER NOT NULL,
  byte_len     INTEGER NOT NULL
);
CREATE INDEX events_by_session ON events(session_id, ts, id);
CREATE INDEX events_by_file ON events(file_id);

CREATE VIRTUAL TABLE events_fts USING fts5(
  text, content='events', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE tool_calls (
  session_id      TEXT NOT NULL,
  tool_use_id     TEXT NOT NULL,
  file_id         INTEGER NOT NULL,
  agent_id        TEXT,
  name            TEXT NOT NULL,
  target          TEXT,
  started_at      INTEGER NOT NULL,
  ended_at        INTEGER,
  is_error        INTEGER NOT NULL DEFAULT 0,
  denied          TEXT,
  use_event_id    INTEGER NOT NULL,
  result_event_id INTEGER,
  PRIMARY KEY (session_id, tool_use_id)
);
CREATE INDEX tool_calls_by_file ON tool_calls(file_id);

CREATE TABLE file_ops (
  session_id  TEXT NOT NULL,
  file_id     INTEGER NOT NULL,
  agent_id    TEXT,
  path        TEXT NOT NULL,
  op          TEXT NOT NULL,
  tool_use_id TEXT NOT NULL,
  ts          INTEGER NOT NULL
);
CREATE INDEX file_ops_by_session ON file_ops(session_id, path);
CREATE INDEX file_ops_by_file ON file_ops(file_id);
CREATE INDEX file_ops_by_call ON file_ops(session_id, tool_use_id);

CREATE TABLE usage (
  session_id  TEXT NOT NULL,
  message_id  TEXT NOT NULL,
  file_id     INTEGER NOT NULL,
  agent_id    TEXT,
  model       TEXT NOT NULL,
  ts          INTEGER NOT NULL,
  input_tokens          INTEGER NOT NULL,
  output_tokens         INTEGER NOT NULL,
  cache_read_tokens     INTEGER NOT NULL,
  cache_creation_tokens INTEGER NOT NULL,
  PRIMARY KEY (session_id, message_id)
);
CREATE INDEX usage_by_file ON usage(file_id);

CREATE TABLE cost_states (
  session_id    TEXT NOT NULL,
  start_time    INTEGER NOT NULL,
  file_id       INTEGER NOT NULL,
  cost_usd      REAL NOT NULL,
  lines_added   INTEGER NOT NULL,
  lines_removed INTEGER NOT NULL,
  PRIMARY KEY (session_id, start_time)
);

-- One row per request sent to the model. A request stores its message list as
-- a delta: the first \`keep\` messages of request \`base\`, then the \`tail\` hashes.
CREATE TABLE api_requests (
  file_id      INTEGER NOT NULL,
  id           TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  ts           INTEGER NOT NULL,
  model        TEXT,
  effort       TEXT,
  max_tokens   INTEGER,
  thinking     TEXT,
  query_source TEXT,
  shape_hash   TEXT,
  base         TEXT,
  keep         INTEGER NOT NULL DEFAULT 0,
  tail         TEXT NOT NULL DEFAULT '[]',
  byte_offset  INTEGER NOT NULL,
  PRIMARY KEY (file_id, id)
);
CREATE INDEX api_requests_by_pos ON api_requests(file_id, byte_offset);

-- Request parts stored by hash: 'message' is one message of a request that is
-- not a transcript record (mostly harness notes), 'shape' is system prompt + tools.
CREATE TABLE api_blobs (
  file_id     INTEGER NOT NULL,
  hash        TEXT NOT NULL,
  kind        TEXT NOT NULL,
  role        TEXT,
  byte_offset INTEGER NOT NULL,
  byte_len    INTEGER NOT NULL,
  PRIMARY KEY (file_id, hash)
);
`;

export function defaultDbPath(): string {
  const base = process.env['XDG_CACHE_HOME'] || join(homedir(), '.cache');
  return join(base, 'agent-flight-recorder', 'index.db');
}

export function defaultTranscriptRoot(): string {
  const base = process.env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude');
  return join(base, 'projects');
}

function dropEverything(db: DatabaseSync): void {
  const rows = db
    .prepare(`SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND type IN ('table', 'view')`)
    .all() as { type: string; name: string }[];
  // Dropping the FTS table removes its shadow tables, so skip those.
  const shadow = /^events_fts_/;
  for (const row of rows) {
    if (shadow.test(row.name)) continue;
    db.exec(`DROP ${row.type === 'view' ? 'VIEW' : 'TABLE'} IF EXISTS "${row.name}"`);
  }
}

/**
 * Opens the index database, creating or rebuilding it when the schema version
 * differs. The index is a cache of the transcripts and is safe to throw away.
 */
export function openDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = OFF;');

  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (version !== SCHEMA_VERSION) {
    dropEverything(db);
    db.exec(DDL);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }
  return db;
}
