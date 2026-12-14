import type { ContextMessage, ContextSnapshot } from '@afr/api';
import { contextParts } from './context-panel';

const message = (role: ContextMessage['role'], bytes: number): ContextMessage => ({
  index: 0,
  hash: 'h',
  role,
  source: 'blob',
  bytes,
  eventId: null,
  preview: '',
  isNew: false,
});

const snapshot = (over: Partial<ContextSnapshot>): ContextSnapshot => ({
  eventId: 1,
  fileId: 1,
  agentId: null,
  requestId: 'r',
  requestIndex: 0,
  requestCount: 1,
  ts: 0,
  model: null,
  effort: null,
  maxTokens: null,
  thinking: null,
  querySource: null,
  systemBytes: 0,
  systemParts: 0,
  tools: [],
  messages: [],
  dropped: 0,
  ...over,
});

describe('contextParts', () => {
  it('groups sizes by content, largest first, and scales bars to the largest', () => {
    const parts = contextParts(
      snapshot({
        systemBytes: 100,
        systemParts: 1,
        tools: [{ name: 'Bash', bytes: 300 }, { name: 'Read', bytes: 100 }],
        messages: [message('user', 150), message('assistant', 50), message('user', 50), message('system', 20)],
      }),
    );
    expect(parts.map((p) => [p.label, p.bytes, p.detail])).toEqual([
      ['Tool definitions', 400, '2 tools'],
      ['User turns and tool results', 200, '2 messages'],
      ['System prompt', 100, '1 part'],
      ['Assistant turns', 50, '1 message'],
      ['Harness notes', 20, '1 message'],
    ]);
    expect(parts[0]!.share).toBe(1);
    expect(parts[1]!.share).toBe(0.5);
  });

  it('leaves out empty groups', () => {
    expect(contextParts(snapshot({ messages: [message(null, 10)] }))).toEqual([]);
  });
});
