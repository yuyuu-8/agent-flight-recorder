import { ChangeDetectionStrategy, Component, computed, inject, input, output, resource, signal } from '@angular/core';
import type { EventBody, EventRow } from '@afr/api';
import { Api } from '../api';
import { ContextPanel } from './context-panel';
import * as fmt from '../fmt';
import { toolDiffs } from './diff';
import { FLAG_LABELS, kindLabel } from './kinds';

interface Field {
  name: string;
  value: string;
}

/** Input fields a diff already shows; listing them again would only repeat it. */
const DIFFED_FIELDS = new Set(['old_string', 'new_string', 'content', 'edits']);

function parseInput(body: EventBody | undefined): Record<string, unknown> | null {
  if (!body || body.format !== 'json' || body.truncated) return null;
  try {
    const parsed: unknown = JSON.parse(body.text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Shows tool input as named fields, so multi-line strings read as text instead of escaped JSON. */
function toFields(input: Record<string, unknown>, skip: Set<string> | null): Field[] {
  return Object.entries(input)
    .filter(([name]) => !skip?.has(name))
    .map(([name, value]) => ({ name, value: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }));
}

@Component({
  selector: 'app-event-detail',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContextPanel],
  templateUrl: './event-detail.html',
  styleUrl: './event-detail.scss',
})
export class EventDetail {
  readonly row = input.required<EventRow>();
  /** Asks the log to select another event, e.g. the result of this call. */
  readonly jump = output<number>();
  readonly closed = output<void>();

  private readonly api = inject(Api);
  protected readonly fmt = fmt;

  /** Which view of the event is open; it stays put while moving through the log. */
  protected readonly tab = signal<'event' | 'context'>('event');

  protected readonly isTool = computed(() => this.row().kind === 'tool_use' || this.row().kind === 'tool_result');
  protected readonly label = computed(() => {
    const row = this.row();
    return this.isTool() ? (row.toolName ?? 'tool') : kindLabel(row.kind, row.toolName, row.subtype);
  });
  protected readonly flags = computed(() =>
    this.row()
      .flags.map((flag) => FLAG_LABELS[flag])
      .filter((label): label is string => !!label),
  );

  /** For a tool event, the ids of its call and its result, whichever of the two is selected. */
  private readonly callId = computed(() => {
    const row = this.row();
    return row.kind === 'tool_result' ? row.pairId : row.id;
  });
  private readonly resultId = computed(() => {
    const row = this.row();
    return row.kind === 'tool_use' ? row.pairId : row.kind === 'tool_result' ? row.id : null;
  });

  protected readonly main = resource({
    params: () => (this.isTool() ? this.callId() : this.row().id),
    loader: ({ params }) => (params === null ? Promise.resolve(undefined) : this.api.body(params)),
  });
  protected readonly result = resource({
    params: () => this.resultId(),
    loader: ({ params }) => (params === null ? Promise.resolve(undefined) : this.api.body(params)),
  });

  private readonly toolInput = computed(() => (this.isTool() ? parseInput(this.main.value()) : null));
  protected readonly diffs = computed(() => {
    const input = this.toolInput();
    return input ? toolDiffs(this.row().toolName, input) : null;
  });
  protected readonly fields = computed(() => {
    const input = this.toolInput();
    return input ? toFields(input, this.diffs() ? DIFFED_FIELDS : null) : null;
  });

  protected readonly pairLabel = computed(() => {
    const row = this.row();
    if (row.pairId === null) return null;
    return row.kind === 'tool_use' ? 'Go to result' : 'Go to call';
  });
}
