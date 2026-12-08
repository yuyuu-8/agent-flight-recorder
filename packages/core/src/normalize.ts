/**
 * Turns one raw Claude Code transcript record into normalized pieces.
 *
 * The transcript format is undocumented and changes between Claude Code
 * versions, so everything here is defensive: unknown record types and unknown
 * fields are ignored, never thrown on.
 */

import type { EventKind } from './api-types.ts';

export type EventFlag =
  | 'meta'
  | 'compact_summary'
  | 'compaction'
  | 'interrupted'
  | 'denied'
  | 'api_error'
  | 'refusal';

export interface NormEvent {
  kind: EventKind;
  uuid: string | null;
  parentUuid: string | null;
  /** Epoch milliseconds, or null when the record carries no timestamp. */
  ts: number | null;
  /** Index of the content block inside the record; 0 for single-block records. */
  blockIndex: number;
  /** One line, at most PREVIEW_MAX characters. */
  preview: string;
  /** Searchable text, at most TEXT_MAX characters. Empty for non-text events. */
  text: string;
  /** Length of the full, uncapped text. */
  textLen: number;
  toolUseId: string | null;
  toolName: string | null;
  /** What the tool call acts on: a path, a command, a pattern. */
  toolTarget: string | null;
  subtype: string | null;
  isError: boolean;
  flags: EventFlag[];
}

export interface NormUsage {
  messageId: string;
  model: string;
  ts: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export type FileOpKind = 'read' | 'edit' | 'write';

export interface NormFileOp {
  path: string;
  op: FileOpKind;
  toolUseId: string;
  ts: number | null;
}

export interface NormCostState {
  /** Start time of the Claude Code process that wrote the record. */
  startTime: number;
  totalCostUsd: number;
  linesAdded: number;
  linesRemoved: number;
}

export interface NormMeta {
  aiTitle?: string;
  customTitle?: string;
  cwd?: string;
  gitBranch?: string;
  version?: string;
  cost?: NormCostState;
}

export interface NormResult {
  events: NormEvent[];
  usage: NormUsage | null;
  fileOps: NormFileOp[];
  meta: NormMeta;
}

export const PREVIEW_MAX = 240;
export const TEXT_MAX = 16_000;

/** Record types that never produce events; the indexer skips them unparsed. */
export const SKIPPED_TYPE_PREFIXES = ['{"type":"api-request'];

type Json = Record<string, unknown>;

const FILE_OPS: Record<string, FileOpKind> = {
  Read: 'read',
  Edit: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  Write: 'write',
};

const TARGET_KEYS = [
  'file_path',
  'notebook_path',
  'path',
  'command',
  'pattern',
  'url',
  'query',
  'description',
  'skill',
  'prompt',
];

function isObj(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

export function parseTs(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}

export function makePreview(text: string): string {
  const flat = text.slice(0, PREVIEW_MAX * 4).replace(/\s+/g, ' ').trim();
  return flat.length > PREVIEW_MAX ? flat.slice(0, PREVIEW_MAX - 1) + '…' : flat;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function describeMedia(block: Json): string {
  const source = isObj(block['source']) ? block['source'] : {};
  const mediaType = str(source['media_type']) ?? str(block['type']) ?? 'media';
  const data = str(source['data']);
  // base64 encodes 3 bytes in 4 characters
  return data ? `[${mediaType}, ${formatBytes(Math.floor((data.length * 3) / 4))}]` : `[${mediaType}]`;
}

/** Flattens the `content` of a tool_result block (string or block list) to text. */
export function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!isObj(block)) continue;
    const text = str(block['text']);
    if (block['type'] === 'text' && text !== null) parts.push(text);
    else if (block['type'] === 'tool_reference') parts.push(`[tool: ${str(block['tool_name']) ?? '?'}]`);
    else parts.push(describeMedia(block));
  }
  return parts.join('\n');
}

export function toolTarget(input: unknown): string | null {
  if (!isObj(input)) return null;
  for (const key of TARGET_KEYS) {
    const value = str(input[key]);
    if (value) return makePreview(value);
  }
  return null;
}

function baseEvent(rec: Json, kind: EventKind, blockIndex: number, flags: EventFlag[]): NormEvent {
  return {
    kind,
    uuid: str(rec['uuid']),
    parentUuid: str(rec['parentUuid']),
    ts: parseTs(rec['timestamp']),
    blockIndex,
    preview: '',
    text: '',
    textLen: 0,
    toolUseId: null,
    toolName: null,
    toolTarget: null,
    subtype: null,
    isError: false,
    flags: [...flags],
  };
}

function withText(ev: NormEvent, text: string): NormEvent {
  ev.preview = makePreview(text);
  ev.text = text.length > TEXT_MAX ? text.slice(0, TEXT_MAX) : text;
  ev.textLen = text.length;
  return ev;
}

function normalizeUser(rec: Json, out: NormResult): void {
  const message = isObj(rec['message']) ? rec['message'] : {};
  const flags: EventFlag[] = [];
  if (rec['isMeta'] === true) flags.push('meta');
  if (rec['isCompactSummary'] === true) flags.push('compact_summary');
  if (rec['interruptedByCancel'] === true) flags.push('interrupted');
  const denial = str(rec['toolDenialKind']);

  const content = message['content'];
  const blocks: unknown[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];

  blocks.forEach((block, i) => {
    if (!isObj(block)) return;
    switch (block['type']) {
      case 'text': {
        const text = str(block['text']) ?? '';
        const ev = withText(baseEvent(rec, 'user_text', i, flags), text);
        if (text.startsWith('[Request interrupted by user') && !ev.flags.includes('interrupted')) {
          ev.flags.push('interrupted');
        }
        out.events.push(ev);
        break;
      }
      case 'tool_result': {
        const ev = withText(baseEvent(rec, 'tool_result', i, flags), toolResultText(block['content']));
        ev.toolUseId = str(block['tool_use_id']);
        ev.isError = block['is_error'] === true;
        if (denial) {
          ev.flags.push('denied');
          ev.subtype = denial;
        }
        out.events.push(ev);
        break;
      }
      case 'image':
      case 'document': {
        const ev = baseEvent(rec, 'image', i, flags);
        ev.preview = describeMedia(block);
        out.events.push(ev);
        break;
      }
      default:
        break;
    }
  });
}

function normalizeAssistant(rec: Json, out: NormResult): void {
  const message = isObj(rec['message']) ? rec['message'] : {};
  const flags: EventFlag[] = [];
  if (rec['isApiErrorMessage'] === true) flags.push('api_error');
  const ts = parseTs(rec['timestamp']);
  const content = Array.isArray(message['content']) ? message['content'] : [];

  content.forEach((block, i) => {
    if (!isObj(block)) return;
    switch (block['type']) {
      case 'text':
        out.events.push(withText(baseEvent(rec, 'assistant_text', i, flags), str(block['text']) ?? ''));
        break;
      case 'thinking': {
        const ev = withText(baseEvent(rec, 'thinking', i, flags), str(block['thinking']) ?? '');
        if (!ev.preview) {
          const ms = num(rec['thinkingDurationMs']);
          ev.preview = ms ? `(thinking not recorded, ${(ms / 1000).toFixed(1)}s)` : '(thinking not recorded)';
        }
        out.events.push(ev);
        break;
      }
      case 'tool_use': {
        const input = block['input'];
        const name = str(block['name']) ?? 'unknown';
        const id = str(block['id']);
        const ev = withText(baseEvent(rec, 'tool_use', i, flags), isObj(input) ? JSON.stringify(input) : '');
        ev.toolUseId = id;
        ev.toolName = name;
        ev.toolTarget = toolTarget(input);
        ev.preview = ev.toolTarget ?? ev.preview;
        out.events.push(ev);

        const op = FILE_OPS[name];
        const path = isObj(input) ? (str(input['file_path']) ?? str(input['notebook_path'])) : null;
        if (op && path && id) out.fileOps.push({ path, op, toolUseId: id, ts });
        break;
      }
      default:
        break;
    }
  });

  const usage = message['usage'];
  const messageId = str(message['id']);
  const model = str(message['model']);
  if (isObj(usage) && messageId && model && model !== '<synthetic>') {
    out.usage = {
      messageId,
      model,
      ts,
      inputTokens: num(usage['input_tokens']),
      outputTokens: num(usage['output_tokens']),
      cacheReadTokens: num(usage['cache_read_input_tokens']),
      cacheCreationTokens: num(usage['cache_creation_input_tokens']),
    };
  }
}

function normalizeSystem(rec: Json, out: NormResult): void {
  const subtype = str(rec['subtype']);
  const flags: EventFlag[] = [];
  if (rec['isMeta'] === true) flags.push('meta');
  if (subtype === 'compact_boundary') flags.push('compaction');
  if (subtype === 'api_error') flags.push('api_error');
  if (subtype?.startsWith('model_refusal')) flags.push('refusal');

  let text = str(rec['content']) ?? '';
  if (subtype === 'turn_duration') text = `turn took ${(num(rec['durationMs']) / 1000).toFixed(1)}s`;
  if (subtype === 'api_error' && !text) {
    const error = rec['error'];
    text = isObj(error) ? JSON.stringify(error) : (str(error) ?? 'API error');
  }

  const ev = withText(baseEvent(rec, 'system', 0, flags), text);
  ev.subtype = subtype;
  ev.isError = rec['level'] === 'error';
  out.events.push(ev);
}

function normalizeAttachment(rec: Json, out: NormResult): void {
  const attachment = isObj(rec['attachment']) ? rec['attachment'] : {};
  const ev = baseEvent(rec, 'attachment', 0, ['meta']);
  ev.subtype = str(attachment['type']);
  const detail = str(attachment['filename']) ?? str(attachment['path']) ?? '';
  ev.preview = makePreview(detail);
  out.events.push(ev);
}

export function normalizeRecord(rec: unknown): NormResult {
  const out: NormResult = { events: [], usage: null, fileOps: [], meta: {} };
  if (!isObj(rec)) return out;

  switch (rec['type']) {
    case 'user':
      normalizeUser(rec, out);
      break;
    case 'assistant':
      normalizeAssistant(rec, out);
      break;
    case 'system':
      normalizeSystem(rec, out);
      break;
    case 'attachment':
      normalizeAttachment(rec, out);
      break;
    case 'ai-title': {
      const title = str(rec['aiTitle']);
      if (title) out.meta.aiTitle = title;
      return out;
    }
    case 'custom-title': {
      const title = str(rec['customTitle']);
      if (title) out.meta.customTitle = title;
      return out;
    }
    case 'cost-state':
      if (typeof rec['totalCostUSD'] === 'number') {
        out.meta.cost = {
          startTime: num(rec['startTime']),
          totalCostUsd: rec['totalCostUSD'],
          linesAdded: num(rec['totalLinesAdded']),
          linesRemoved: num(rec['totalLinesRemoved']),
        };
      }
      return out;
    default:
      return out;
  }

  const cwd = str(rec['cwd']);
  const gitBranch = str(rec['gitBranch']);
  const version = str(rec['version']);
  if (cwd) out.meta.cwd = cwd;
  if (gitBranch) out.meta.gitBranch = gitBranch;
  if (version) out.meta.version = version;
  return out;
}
