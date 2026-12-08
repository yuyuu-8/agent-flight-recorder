import { ChangeDetectionStrategy, Component, computed, inject, input, output, resource } from '@angular/core';
import type { EventBody, EventRow } from '@afr/api';
import { Api } from '../api';
import * as fmt from '../fmt';
import { FLAG_LABELS, kindLabel } from './kinds';

interface Field {
  name: string;
  value: string;
}

/** Shows tool input as named fields, so multi-line strings read as text instead of escaped JSON. */
function toFields(body: EventBody | undefined): Field[] | null {
  if (!body || body.format !== 'json' || body.truncated) return null;
  try {
    const parsed: unknown = JSON.parse(body.text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return Object.entries(parsed).map(([name, value]) => ({
      name,
      value: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    }));
  } catch {
    return null;
  }
}

@Component({
  selector: 'app-event-detail',
  changeDetection: ChangeDetectionStrategy.OnPush,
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

  protected readonly fields = computed(() => (this.isTool() ? toFields(this.main.value()) : null));

  protected readonly pairLabel = computed(() => {
    const row = this.row();
    if (row.pairId === null) return null;
    return row.kind === 'tool_use' ? 'Go to result' : 'Go to call';
  });
}
