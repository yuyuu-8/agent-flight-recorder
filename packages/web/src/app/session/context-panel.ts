import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, output, resource, signal } from '@angular/core';
import type { ContextBlob, ContextMessage, ContextSnapshot } from '@afr/api';
import { Api } from '../api';
import * as fmt from '../fmt';

interface Part {
  label: string;
  detail: string;
  bytes: number;
  /** Share of the largest part, for the bar. */
  share: number;
}

const ROLE_LABELS: Record<string, string> = { user: 'user', assistant: 'assistant', system: 'note' };
const TAIL = 150;

/** Sizes of the request by what the content is, largest first. */
export function contextParts(ctx: ContextSnapshot): Part[] {
  const sum = (list: ContextMessage[]) => list.reduce((total, m) => total + m.bytes, 0);
  const of = (role: ContextMessage['role']) => ctx.messages.filter((m) => m.role === role);
  const plural = (n: number, word: string) => `${fmt.count(n)} ${word}${n === 1 ? '' : 's'}`;
  const toolBytes = ctx.tools.reduce((total, tool) => total + tool.bytes, 0);
  const parts = [
    { label: 'System prompt', detail: plural(ctx.systemParts, 'part'), bytes: ctx.systemBytes },
    { label: 'Tool definitions', detail: plural(ctx.tools.length, 'tool'), bytes: toolBytes },
    { label: 'Harness notes', detail: plural(of('system').length, 'message'), bytes: sum(of('system')) },
    { label: 'User turns and tool results', detail: plural(of('user').length, 'message'), bytes: sum(of('user')) },
    { label: 'Assistant turns', detail: plural(of('assistant').length, 'message'), bytes: sum(of('assistant')) },
  ].filter((part) => part.bytes > 0);
  const max = Math.max(1, ...parts.map((part) => part.bytes));
  return parts.sort((a, b) => b.bytes - a.bytes).map((part) => ({ ...part, share: part.bytes / max }));
}

@Component({
  selector: 'app-context-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './context-panel.html',
  styleUrl: './context-panel.scss',
})
export class ContextPanel {
  readonly eventId = input.required<number>();
  /** Asks the log to select the event behind a message. */
  readonly jump = output<number>();

  private readonly api = inject(Api);
  protected readonly fmt = fmt;

  protected readonly context = resource({
    params: () => this.eventId(),
    loader: ({ params }) => this.api.context(params),
  });

  protected readonly parts = computed(() => {
    const ctx = this.context.value();
    return ctx ? contextParts(ctx) : [];
  });
  protected readonly total = computed(() => this.parts().reduce((sum, part) => sum + part.bytes, 0));
  protected readonly sortedTools = computed(() => [...(this.context.value()?.tools ?? [])].sort((a, b) => b.bytes - a.bytes));
  protected readonly unmatched = computed(() => this.context.value()?.messages.filter((m) => m.source === 'unknown').length ?? 0);

  protected readonly notesOnly = signal(false);
  protected readonly showAll = linkedSignal({ source: () => this.eventId(), computation: () => false });
  private readonly filtered = computed(() => {
    const messages = this.context.value()?.messages ?? [];
    return this.notesOnly() ? messages.filter((m) => m.role === 'system') : messages;
  });
  protected readonly hidden = computed(() => (this.showAll() ? 0 : Math.max(0, this.filtered().length - TAIL)));
  /** The end of the list is what the model read last, so that is what shows first. */
  protected readonly visible = computed(() => this.filtered().slice(this.hidden()));

  /** A stored message opened in place: transcript messages open in the log instead. */
  protected readonly open = linkedSignal<number, string | null>({ source: () => this.eventId(), computation: () => null });
  protected readonly blob = resource<ContextBlob | undefined, { fileId: number; hash: string } | null>({
    params: () => {
      const ctx = this.context.value();
      const hash = this.open();
      return ctx && hash ? { fileId: ctx.fileId, hash } : null;
    },
    loader: ({ params }) => (params ? this.api.contextBlob(params.fileId, params.hash) : Promise.resolve(undefined)),
  });

  protected roleLabel(message: ContextMessage): string {
    return message.role ? (ROLE_LABELS[message.role] ?? message.role) : '?';
  }

  protected pick(message: ContextMessage): void {
    if (message.eventId !== null) this.jump.emit(message.eventId);
    else if (message.source === 'blob') this.open.update((hash) => (hash === message.hash ? null : message.hash));
  }
}
