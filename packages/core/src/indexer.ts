import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { estimateCost, type TokenUsage } from './pricing.ts';
import { normalizeRecord, SKIPPED_TYPE_PREFIXES, type NormEvent, type NormResult } from './normalize.ts';
import { readLines } from './reader.ts';

export interface TranscriptFile {
  path: string;
  projectDir: string;
  sessionId: string;
  /** null for the main transcript, the agent id for a subagent transcript. */
  agentId: string | null;
  size: number;
  mtimeMs: number;
}

export interface IndexProgress {
  done: number;
  total: number;
  file: TranscriptFile;
}

export interface IndexStats {
  files: number;
  indexedFiles: number;
  newEvents: number;
  removedFiles: number;
  ms: number;
}

interface FileRow {
  id: number;
  size: number;
  mtime_ms: number;
  byte_offset: number;
}

const API_PREFIX = Buffer.from(SKIPPED_TYPE_PREFIXES[0]!);
/** Blob lines run to megabytes, so their few indexed fields are read from the head of the line. */
const BLOB_HEAD = 400;

async function listDir(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function describe(
  path: string,
  projectDir: string,
  sessionId: string,
  agentId: string | null,
): Promise<TranscriptFile | null> {
  try {
    const info = await stat(path);
    return { path, projectDir, sessionId, agentId, size: info.size, mtimeMs: Math.floor(info.mtimeMs) };
  } catch {
    return null;
  }
}

/**
 * Describes one transcript by its path, or returns null when the path is not a
 * transcript under `root` or the file is gone. The live watcher uses this.
 */
export async function transcriptFromPath(root: string, path: string): Promise<TranscriptFile | null> {
  const parts = relative(root, path).split(sep);
  const name = parts.at(-1) ?? '';
  if (parts[0] === '..' || !name.endsWith('.jsonl')) return null;
  if (parts.length === 2) return describe(path, parts[0]!, name.slice(0, -6), null);
  const agent = /^agent-(.+)\.jsonl$/.exec(name)?.[1];
  if (parts.length === 4 && parts[2] === 'subagents' && agent) return describe(path, parts[0]!, parts[1]!, agent);
  return null;
}

/**
 * Finds transcripts under a Claude Code `projects` directory:
 *   <project>/<session>.jsonl                          main transcript
 *   <project>/<session>/subagents/agent-<id>.jsonl     subagent transcript
 */
export async function discoverFiles(root: string): Promise<TranscriptFile[]> {
  const found: TranscriptFile[] = [];
  for (const project of await listDir(root)) {
    if (!project.isDirectory()) continue;
    const projectPath = join(root, project.name);
    for (const entry of await listDir(projectPath)) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const file = await describe(join(projectPath, entry.name), project.name, entry.name.slice(0, -6), null);
        if (file) found.push(file);
      } else if (entry.isDirectory()) {
        const subagents = join(projectPath, entry.name, 'subagents');
        for (const sub of await listDir(subagents)) {
          const match = /^agent-(.+)\.jsonl$/.exec(sub.name);
          if (!sub.isFile() || !match?.[1]) continue;
          const file = await describe(join(subagents, sub.name), project.name, entry.name, match[1]);
          if (file) found.push(file);
        }
      }
    }
  }
  // Main transcripts first, so a session row exists before its subagents.
  return found.sort((a, b) => Number(a.agentId !== null) - Number(b.agentId !== null) || a.path.localeCompare(b.path));
}

export class Indexer {
  private readonly db: DatabaseSync;
  private readonly s: Record<string, StatementSync>;

  constructor(db: DatabaseSync) {
    this.db = db;
    const p = (sql: string) => db.prepare(sql);
    this.s = {
      fileGet: p('SELECT id, size, mtime_ms, byte_offset FROM files WHERE path = ?'),
      fileInsert: p('INSERT INTO files (path, session_id, agent_id) VALUES (?, ?, ?)'),
      fileUpdate: p('UPDATE files SET size = ?, mtime_ms = ?, byte_offset = ? WHERE id = ?'),
      sessionInsert: p('INSERT OR IGNORE INTO sessions (id, project_dir) VALUES (?, ?)'),
      agentUpsert: p(
        `INSERT INTO agents (session_id, agent_id, agent_type, description, tool_use_id) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (session_id, agent_id) DO UPDATE SET
           agent_type = excluded.agent_type, description = excluded.description, tool_use_id = excluded.tool_use_id`,
      ),
      eventInsert: p(
        `INSERT INTO events (session_id, file_id, agent_id, ts, kind, subtype, uuid, parent_uuid, block_index,
           tool_use_id, tool_name, is_error, flags, preview, text, text_len, byte_offset, byte_len)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      ftsInsert: p('INSERT INTO events_fts (rowid, text) VALUES (?, ?)'),
      toolInsert: p(
        `INSERT OR IGNORE INTO tool_calls (session_id, tool_use_id, file_id, agent_id, name, target, started_at, use_event_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      toolName: p('SELECT name FROM tool_calls WHERE session_id = ? AND tool_use_id = ?'),
      toolFinish: p(
        `UPDATE tool_calls SET ended_at = ?, is_error = ?, denied = ?, result_event_id = ?
         WHERE session_id = ? AND tool_use_id = ?`,
      ),
      fileOpInsert: p(
        'INSERT INTO file_ops (session_id, file_id, agent_id, path, op, tool_use_id, ts) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ),
      usageUpsert: p(
        `INSERT INTO usage (session_id, message_id, file_id, agent_id, model, ts,
           input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (session_id, message_id) DO UPDATE SET
           input_tokens = max(input_tokens, excluded.input_tokens),
           output_tokens = max(output_tokens, excluded.output_tokens),
           cache_read_tokens = max(cache_read_tokens, excluded.cache_read_tokens),
           cache_creation_tokens = max(cache_creation_tokens, excluded.cache_creation_tokens)`,
      ),
      costUpsert: p(
        `INSERT INTO cost_states (session_id, start_time, file_id, cost_usd, lines_added, lines_removed)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (session_id, start_time) DO UPDATE SET
           cost_usd = excluded.cost_usd, lines_added = excluded.lines_added, lines_removed = excluded.lines_removed`,
      ),
      setAiTitle: p('UPDATE sessions SET ai_title = ? WHERE id = ?'),
      setCustomTitle: p('UPDATE sessions SET custom_title = ? WHERE id = ?'),
      setContext: p(
        `UPDATE sessions SET cwd = coalesce(cwd, ?), git_branch = coalesce(?, git_branch),
           cc_version = coalesce(?, cc_version) WHERE id = ?`,
      ),
      apiRequestInsert: p(
        `INSERT OR REPLACE INTO api_requests (file_id, id, session_id, ts, model, effort, max_tokens, thinking,
           query_source, shape_hash, base, keep, tail, byte_offset)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      apiBlobInsert: p(
        'INSERT OR IGNORE INTO api_blobs (file_id, hash, kind, role, byte_offset, byte_len) VALUES (?, ?, ?, ?, ?, ?)',
      ),
      refresh: p(REFRESH_SQL),
      costGet: p('SELECT cost_usd FROM sessions WHERE id = ?'),
      usageByModel: p(
        `SELECT model, sum(input_tokens) AS inputTokens, sum(output_tokens) AS outputTokens,
                sum(cache_read_tokens) AS cacheReadTokens, sum(cache_creation_tokens) AS cacheCreationTokens
         FROM usage WHERE session_id = ? GROUP BY model`,
      ),
      costEstimate: p('UPDATE sessions SET cost_usd = ?, cost_estimated = 1 WHERE id = ?'),
    };
  }

  /** Indexes every transcript under `root`, reading only what changed since the last run. */
  async indexAll(root: string, onProgress?: (p: IndexProgress) => void): Promise<IndexStats> {
    const started = Date.now();
    const files = await discoverFiles(root);
    const stats: IndexStats = { files: files.length, indexedFiles: 0, newEvents: 0, removedFiles: 0, ms: 0 };

    stats.removedFiles = this.removeMissing(new Set(files.map((f) => f.path)));

    let done = 0;
    for (const file of files) {
      const added = await this.indexFile(file);
      if (added !== null) {
        stats.indexedFiles++;
        stats.newEvents += added;
      }
      onProgress?.({ done: ++done, total: files.length, file });
    }
    stats.ms = Date.now() - started;
    return stats;
  }

  /**
   * Indexes the unread tail of one transcript.
   * Returns the number of events added, or null when the file was unchanged.
   */
  async indexFile(file: TranscriptFile): Promise<number | null> {
    let row = this.s['fileGet']!.get(file.path) as FileRow | undefined;
    if (row && row.size === file.size && row.mtime_ms === file.mtimeMs) return null;

    if (!row) {
      const res = this.s['fileInsert']!.run(file.path, file.sessionId, file.agentId);
      row = { id: Number(res.lastInsertRowid), size: 0, mtime_ms: 0, byte_offset: 0 };
    } else if (file.size < row.byte_offset) {
      // The file shrank: it was rewritten, so nothing indexed from it can be trusted.
      this.purgeFile(row.id);
      this.rebuildFts();
      row.byte_offset = 0;
    }

    this.s['sessionInsert']!.run(file.sessionId, file.projectDir);
    if (file.agentId) await this.indexAgentMeta(file);

    const fileId = row.id;
    let offset = row.byte_offset;
    let added = 0;
    let lastTs = 0;

    this.db.exec('BEGIN');
    try {
      for await (const line of readLines(file.path, offset)) {
        offset = line.offset + line.bytes.length + 1;
        if (line.bytes.length === 0) continue;
        if (line.bytes.subarray(0, API_PREFIX.length).equals(API_PREFIX)) {
          this.storeApiRecord(file, fileId, line.bytes, line.offset);
          continue;
        }

        let record: unknown;
        try {
          record = JSON.parse(line.bytes.toString('utf8'));
        } catch {
          continue; // a corrupt line must not stop the rest of the file
        }
        const norm = normalizeRecord(record);
        lastTs = this.store(file, fileId, norm, line.offset, line.bytes.length, lastTs);
        added += norm.events.length;
      }
      this.s['fileUpdate']!.run(file.size, file.mtimeMs, offset, fileId);
      this.refreshSession(file.sessionId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return added;
  }

  private store(
    file: TranscriptFile,
    fileId: number,
    norm: NormResult,
    byteOffset: number,
    byteLen: number,
    lastTs: number,
  ): number {
    const { sessionId, agentId } = file;
    const s = this.s;

    for (const ev of norm.events) {
      const ts = ev.ts ?? lastTs;
      lastTs = ts;
      const toolName = ev.kind === 'tool_result' ? this.lookupToolName(sessionId, ev) : ev.toolName;
      const res = s['eventInsert']!.run(
        sessionId,
        fileId,
        agentId,
        ts,
        ev.kind,
        ev.subtype,
        ev.uuid,
        ev.parentUuid,
        ev.blockIndex,
        ev.toolUseId,
        toolName,
        ev.isError ? 1 : 0,
        ev.flags.join(','),
        ev.preview,
        ev.text,
        ev.textLen,
        byteOffset,
        byteLen,
      );
      const eventId = Number(res.lastInsertRowid);
      if (ev.text) s['ftsInsert']!.run(eventId, ev.text);

      if (ev.kind === 'tool_use' && ev.toolUseId) {
        s['toolInsert']!.run(sessionId, ev.toolUseId, fileId, agentId, ev.toolName, ev.toolTarget, ts, eventId);
      } else if (ev.kind === 'tool_result' && ev.toolUseId) {
        const denied = ev.flags.includes('denied') ? (ev.subtype ?? 'denied') : null;
        s['toolFinish']!.run(ts, ev.isError ? 1 : 0, denied, eventId, sessionId, ev.toolUseId);
      }
    }

    for (const op of norm.fileOps) {
      s['fileOpInsert']!.run(sessionId, fileId, agentId, op.path, op.op, op.toolUseId, op.ts ?? lastTs);
    }

    const u = norm.usage;
    if (u) {
      s['usageUpsert']!.run(
        sessionId,
        u.messageId,
        fileId,
        agentId,
        u.model,
        u.ts ?? lastTs,
        u.inputTokens,
        u.outputTokens,
        u.cacheReadTokens,
        u.cacheCreationTokens,
      );
    }

    // Session-level metadata comes from the main transcript only.
    if (agentId === null) {
      const m = norm.meta;
      if (m.aiTitle) s['setAiTitle']!.run(m.aiTitle, sessionId);
      if (m.customTitle) s['setCustomTitle']!.run(m.customTitle, sessionId);
      if (m.cwd || m.gitBranch || m.version) {
        s['setContext']!.run(m.cwd ?? null, m.gitBranch ?? null, m.version ?? null, sessionId);
      }
      if (m.cost) {
        s['costUpsert']!.run(
          sessionId,
          m.cost.startTime,
          fileId,
          m.cost.totalCostUsd,
          m.cost.linesAdded,
          m.cost.linesRemoved,
        );
      }
    }
    return lastTs;
  }

  /** Indexes an `api-request*` line: the request log Claude Code keeps next to the conversation. */
  private storeApiRecord(file: TranscriptFile, fileId: number, bytes: Buffer, offset: number): void {
    const head = bytes.subarray(0, BLOB_HEAD).toString('latin1');
    const type = /^\{"type":"(api-request[a-z-]*)"/.exec(head)?.[1];

    if (type === 'api-request-blob' || type === 'api-request-shape') {
      const hash = /"(?:hash|shapeHash)":"([^"\\]+)"/.exec(head)?.[1];
      if (!hash) return;
      const kind = type === 'api-request-blob' ? 'message' : 'shape';
      const role = kind === 'message' ? (/"role":"([a-z]+)"/.exec(head)?.[1] ?? null) : null;
      this.s['apiBlobInsert']!.run(fileId, hash, kind, role, offset, bytes.length);
      return;
    }
    if (type !== 'api-request') return;

    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(bytes.toString('utf8'));
    } catch {
      return;
    }
    const str = (v: unknown) => (typeof v === 'string' ? v : null);
    const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
    const id = str(rec['id']);
    if (!id) return;
    const params = obj(rec['params']);
    const maxTokens = params['max_tokens'];
    const keep = rec['keep'];
    const tail = Array.isArray(rec['tail']) ? rec['tail'].filter((h) => typeof h === 'string') : [];
    this.s['apiRequestInsert']!.run(
      fileId,
      id,
      file.sessionId,
      Date.parse(str(rec['timestamp']) ?? '') || 0,
      str(params['model']),
      str(obj(params['output_config'])['effort']),
      typeof maxTokens === 'number' ? maxTokens : null,
      str(obj(params['thinking'])['type']),
      str(rec['querySource']),
      str(rec['shapeHash']),
      str(rec['base']),
      typeof keep === 'number' ? keep : 0,
      JSON.stringify(tail),
      offset,
    );
  }

  /** Recomputes the session totals; a session without a cost record gets an estimate from its tokens. */
  private refreshSession(sessionId: string): void {
    this.s['refresh']!.run(sessionId);
    const row = this.s['costGet']!.get(sessionId) as { cost_usd: number | null } | undefined;
    if (!row || row.cost_usd !== null) return;
    const estimate = estimateCost(this.s['usageByModel']!.all(sessionId) as unknown as TokenUsage[]);
    if (estimate !== null) this.s['costEstimate']!.run(estimate, sessionId);
  }

  private lookupToolName(sessionId: string, ev: NormEvent): string | null {
    if (!ev.toolUseId) return null;
    const row = this.s['toolName']!.get(sessionId, ev.toolUseId) as { name: string } | undefined;
    return row?.name ?? null;
  }

  private async indexAgentMeta(file: TranscriptFile): Promise<void> {
    let meta: Record<string, unknown> = {};
    try {
      meta = JSON.parse(await readFile(file.path.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
    } catch {
      // The meta file is optional.
    }
    const text = (v: unknown) => (typeof v === 'string' ? v : null);
    this.s['agentUpsert']!.run(
      file.sessionId,
      file.agentId,
      text(meta['agentType']),
      text(meta['description']),
      text(meta['toolUseId']),
    );
  }

  private purgeFile(fileId: number): void {
    for (const table of ['events', 'tool_calls', 'file_ops', 'usage', 'cost_states', 'api_requests', 'api_blobs']) {
      this.db.prepare(`DELETE FROM ${table} WHERE file_id = ?`).run(fileId);
    }
  }

  private rebuildFts(): void {
    this.db.exec(`INSERT INTO events_fts (events_fts) VALUES ('rebuild')`);
  }

  /** Drops index rows of transcripts that no longer exist on disk. */
  private removeMissing(present: Set<string>): number {
    const known = this.db.prepare('SELECT id, path, session_id FROM files').all() as {
      id: number;
      path: string;
      session_id: string;
    }[];
    const gone = known.filter((f) => !present.has(f.path));
    if (gone.length === 0) return 0;

    this.db.exec('BEGIN');
    for (const file of gone) {
      this.purgeFile(file.id);
      this.db.prepare('DELETE FROM files WHERE id = ?').run(file.id);
    }
    this.db.exec(
      `DELETE FROM agents WHERE NOT EXISTS (
         SELECT 1 FROM files f WHERE f.session_id = agents.session_id AND f.agent_id = agents.agent_id);
       DELETE FROM sessions WHERE id NOT IN (SELECT session_id FROM files);`,
    );
    for (const sessionId of new Set(gone.map((f) => f.session_id))) this.refreshSession(sessionId);
    this.rebuildFts();
    this.db.exec('COMMIT');
    return gone.length;
  }
}

/** A real prompt: typed by a person, not a harness note, command echo or interrupt marker. */
export const REAL_PROMPT = `kind = 'user_text' AND agent_id IS NULL AND flags = ''
  AND preview NOT LIKE '<command-%' AND preview NOT LIKE '<local-command-%' AND preview NOT LIKE '<bash-%'
  AND preview NOT LIKE '<task-notification%' AND preview NOT LIKE '<system-reminder%'
  AND preview NOT LIKE '<ide_%' AND preview NOT LIKE '<browser_instruction%'`;

const REFRESH_SQL = `
UPDATE sessions SET
  started_at   = (SELECT min(ts) FROM events WHERE session_id = ?1 AND ts > 0),
  ended_at     = (SELECT max(ts) FROM events WHERE session_id = ?1),
  event_count  = (SELECT count(*) FROM events WHERE session_id = ?1),
  prompt_count = (SELECT count(*) FROM events WHERE session_id = ?1 AND ${REAL_PROMPT}),
  first_prompt = (SELECT preview FROM events WHERE session_id = ?1 AND ${REAL_PROMPT} ORDER BY ts, id LIMIT 1),
  tool_count   = (SELECT count(*) FROM tool_calls WHERE session_id = ?1),
  error_count  = (SELECT count(*) FROM tool_calls WHERE session_id = ?1 AND is_error = 1),
  agent_count  = (SELECT count(*) FROM files WHERE session_id = ?1 AND agent_id IS NOT NULL),
  input_tokens  = (SELECT coalesce(sum(input_tokens), 0) FROM usage WHERE session_id = ?1),
  output_tokens = (SELECT coalesce(sum(output_tokens), 0) FROM usage WHERE session_id = ?1),
  cache_read_tokens     = (SELECT coalesce(sum(cache_read_tokens), 0) FROM usage WHERE session_id = ?1),
  cache_creation_tokens = (SELECT coalesce(sum(cache_creation_tokens), 0) FROM usage WHERE session_id = ?1),
  cost_usd      = (SELECT sum(cost_usd) FROM cost_states WHERE session_id = ?1),
  cost_estimated = 0,
  lines_added   = (SELECT sum(lines_added) FROM cost_states WHERE session_id = ?1),
  lines_removed = (SELECT sum(lines_removed) FROM cost_states WHERE session_id = ?1)
WHERE id = ?1
`;
