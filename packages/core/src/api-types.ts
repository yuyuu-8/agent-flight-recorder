/**
 * Shapes the server sends to the web app.
 * This file must stay free of imports: the web app compiles it directly.
 */

export type EventKind =
  | 'user_text'
  | 'assistant_text'
  | 'thinking'
  | 'tool_use'
  | 'tool_result'
  | 'image'
  | 'system'
  | 'attachment';

export interface SessionSummary {
  id: string;
  projectDir: string;
  cwd: string | null;
  gitBranch: string | null;
  ccVersion: string | null;
  title: string;
  startedAt: number | null;
  endedAt: number | null;
  eventCount: number;
  promptCount: number;
  toolCount: number;
  errorCount: number;
  agentCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** Null when the transcript has no cost record and its models have no known price. */
  costUsd: number | null;
  /** 1 when costUsd was worked out from token counts at list prices instead of read from the transcript. */
  costEstimated: 0 | 1;
  linesAdded: number | null;
  linesRemoved: number | null;
}

export interface ProjectSummary {
  projectDir: string;
  cwd: string | null;
  sessionCount: number;
  lastActivity: number | null;
  costUsd: number | null;
}

export interface AgentSummary {
  agentId: string;
  agentType: string | null;
  description: string | null;
  toolUseId: string | null;
  eventCount: number;
}

export interface ToolStat {
  name: string;
  calls: number;
  errors: number;
  totalMs: number;
}

export interface ModelUsage {
  model: string;
  messages: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface FileStat {
  path: string;
  reads: number;
  edits: number;
  writes: number;
}

export interface SessionDetail extends SessionSummary {
  agents: AgentSummary[];
  tools: ToolStat[];
  models: ModelUsage[];
  files: FileStat[];
  mainEventCount: number;
}

export interface EventRow {
  id: number;
  agentId: string | null;
  ts: number;
  kind: EventKind;
  subtype: string | null;
  toolUseId: string | null;
  toolName: string | null;
  isError: boolean;
  flags: string[];
  preview: string;
  textLen: number;
  /** For tool rows: how long the call took, null while unfinished. */
  durationMs: number | null;
  /** For tool rows: whether the result was an error. */
  resultError: boolean;
  /** For tool rows: the event id of the matching result or call. */
  pairId: number | null;
}

export interface EventBody {
  id: number;
  kind: EventKind;
  /** Plain text for text-like events; pretty JSON for tool input and raw records. */
  text: string;
  format: 'text' | 'json';
  truncated: boolean;
}

export interface SearchHit {
  eventId: number;
  sessionId: string;
  sessionTitle: string;
  projectDir: string;
  agentId: string | null;
  ts: number;
  kind: EventKind;
  toolName: string | null;
  /** Match context; matched terms are wrapped in \u0001 … \u0002. */
  snippet: string;
}

export type SessionSort = 'recent' | 'cost' | 'tokens' | 'errors' | 'events';
export type AgentFilter = 'main' | 'all' | (string & {});

export interface EventPage {
  total: number;
  offset: number;
  items: EventRow[];
  /** Position of the event asked for with `locate`, when it exists. */
  located?: number | null;
}

export interface SessionPage {
  total: number;
  items: SessionSummary[];
}

export type MarkKind = 'prompt' | 'interrupt' | 'denied' | 'compaction' | 'api_error' | 'refusal';

export interface TimelineLane {
  /** null for the main agent. */
  agentId: string | null;
  label: string;
  /** Vertical slot; subagents that do not overlap in time share one. */
  row: number;
  startTs: number;
  endTs: number;
}

export interface TimelineCall {
  /** Index into Timeline.lanes. */
  lane: number;
  /** Index into Timeline.toolNames. */
  tool: number;
  startTs: number;
  /** Equal to startTs when the call has no recorded result. */
  endTs: number;
  failed: boolean;
  eventId: number;
}

export interface TimelineMark {
  kind: MarkKind;
  lane: number;
  ts: number;
  eventId: number;
}

export interface Timeline {
  lanes: TimelineLane[];
  toolNames: string[];
  calls: TimelineCall[];
  marks: TimelineMark[];
  /** Prompt size of each main-agent reply, in tokens: what the model had in context. */
  context: { ts: number; tokens: number }[];
}

export type FindingKind =
  | 'repeat'
  | 'error_streak'
  | 'correction'
  | 'denied'
  | 'revert'
  | 'thrash'
  | 'reread';

export interface Finding {
  kind: FindingKind;
  /** 1 is worth a look, 3 is a strong sign that the run went wrong here. */
  severity: 1 | 2 | 3;
  /** The event to open: where the pattern starts. */
  eventId: number;
  agentId: string | null;
  ts: number;
  title: string;
  detail: string;
}

export interface Analysis {
  /** In session order. */
  findings: Finding[];
  /**
   * The stretch where the signals are densest, anchored at its first finding.
   * A place to start reading, not a verdict on the cause.
   */
  hotspot: { eventId: number; agentId: string | null; ts: number; signals: number; calls: number } | null;
  /** What the user said right after stopping the agent: usually context it was missing. */
  corrections: { eventId: number; ts: number; text: string }[];
}

/** One main-agent tool call, reduced to what identifies the step when two runs are compared. */
export interface Step {
  eventId: number;
  name: string;
  /** What the call acted on, with the session's working directory removed so runs in different folders line up. */
  target: string;
  failed: boolean;
}

/** One message of a request, in the order the model received it. */
export interface ContextMessage {
  index: number;
  hash: string;
  role: 'user' | 'assistant' | 'system' | null;
  /** blob: stored in the request log; transcript: a conversation turn; unknown: could not be matched. */
  source: 'blob' | 'transcript' | 'unknown';
  /** Size of the content in bytes or characters: a rough stand-in for tokens. Images count as nothing. */
  bytes: number;
  /** First event of the turn, for transcript messages. */
  eventId: number | null;
  preview: string;
  /** Appended by this request rather than carried over from the previous one. */
  isNew: boolean;
}

export interface ContextTool {
  name: string;
  bytes: number;
}

/** What one request to the model contained. */
export interface ContextSnapshot {
  eventId: number;
  fileId: number;
  agentId: string | null;
  requestId: string;
  requestIndex: number;
  requestCount: number;
  ts: number;
  model: string | null;
  effort: string | null;
  maxTokens: number | null;
  thinking: string | null;
  querySource: string | null;
  systemBytes: number;
  systemParts: number;
  tools: ContextTool[];
  messages: ContextMessage[];
  /** Messages of the previous request that this one no longer sends. */
  dropped: number;
}

export interface ContextBlob {
  hash: string;
  role: string | null;
  text: string;
  truncated: boolean;
}

/** A session as text for a model to review. */
export interface SessionDigest {
  text: string;
  /** Events the digest covers. */
  events: number;
  /** Events folded into summary lines to fit the size limit. */
  folded: number;
  /** True when the middle had to be cut as well. */
  truncated: boolean;
}

export interface ReviewPoint {
  /** The event where it happened, or null when the model named none that exists. */
  eventId: number | null;
  title: string;
  detail: string;
}

/** A model's reading of a session: where it went wrong and what the agent lacked. */
export interface AiReview {
  sessionId: string;
  createdAt: number;
  model: string;
  /** Session size when the review was written; a larger session means the review is out of date. */
  eventCount: number;
  verdict: 'went_well' | 'recovered' | 'went_wrong' | 'unclear';
  summary: string;
  /** In session order; the first is the suspected cause. */
  turningPoints: ReviewPoint[];
  missingContext: string[];
  advice: string[];
  digest: { events: number; folded: number; truncated: boolean; chars: number };
  usage: { inputTokens: number; outputTokens: number };
}

export interface AiReviewEstimate {
  model: string;
  chars: number;
  events: number;
  folded: number;
  truncated: boolean;
  /** The stored review, when there is one. */
  review: AiReview | null;
}
