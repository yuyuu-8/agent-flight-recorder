import type { EventKind } from '@afr/api';

const LABELS: Record<EventKind, string> = {
  user_text: 'user',
  assistant_text: 'assistant',
  thinking: 'thinking',
  tool_use: 'tool',
  tool_result: 'result',
  image: 'image',
  system: 'system',
  attachment: 'context',
};

export function kindLabel(kind: EventKind, toolName: string | null, subtype: string | null): string {
  if (kind === 'tool_use') return toolName ?? 'tool';
  if (kind === 'tool_result') return `↳ ${toolName ?? 'result'}`;
  if ((kind === 'system' || kind === 'attachment') && subtype) return subtype.replaceAll('_', ' ');
  return LABELS[kind];
}

/** Flags worth a visible marker on a row, with the wording shown to the reader. */
export const FLAG_LABELS: Record<string, string> = {
  interrupted: 'interrupted',
  denied: 'denied',
  compaction: 'compaction',
  compact_summary: 'summary after compaction',
  api_error: 'API error',
  refusal: 'refusal',
};
