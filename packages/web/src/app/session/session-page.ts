import { CdkVirtualScrollViewport, ScrollingModule } from '@angular/cdk/scrolling';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  Injector,
  input,
  linkedSignal,
  resource,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import type { EventRow } from '@afr/api';
import { Api } from '../api';
import * as fmt from '../fmt';
import { EventDetail } from './event-detail';
import { FLAG_LABELS, kindLabel } from './kinds';

const PAGE = 200;
export const ROW_HEIGHT = 26;

@Component({
  selector: 'app-session-page',
  imports: [ScrollingModule, RouterLink, EventDetail],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './session-page.html',
  styleUrl: './session-page.scss',
})
export class SessionPage {
  /** Route parameter. */
  readonly id = input.required<string>();
  /** Query string: the event to open, and the agent whose log holds it. */
  readonly e = input<string>();
  readonly a = input<string>();

  private readonly api = inject(Api);
  private readonly injector = inject(Injector);
  private readonly viewport = viewChild(CdkVirtualScrollViewport);

  protected readonly fmt = fmt;
  protected readonly rowHeight = ROW_HEIGHT;
  protected readonly kindLabel = kindLabel;

  protected readonly detail = resource({
    params: () => ({ id: this.id(), revision: this.api.revision() }),
    loader: ({ params }) => this.api.session(params.id),
  });

  protected readonly agent = linkedSignal(() => this.a() ?? 'main');
  protected readonly hideNoise = signal(true);

  /** One slot per event in the filtered log; a slot is undefined until its page arrives. */
  protected readonly rows = signal<readonly (EventRow | undefined)[]>([]);
  protected readonly loadError = signal(false);
  protected readonly selected = signal<EventRow | null>(null);

  protected readonly tokens = computed(() => {
    const d = this.detail.value();
    return d ? d.inputTokens + d.outputTokens + d.cacheReadTokens + d.cacheCreationTokens : 0;
  });
  protected readonly editedFiles = computed(() => (this.detail.value()?.files ?? []).filter((f) => f.edits + f.writes > 0));
  protected readonly readOnlyFiles = computed(() => (this.detail.value()?.files ?? []).filter((f) => f.edits + f.writes === 0));

  private requested = new Set<number>();
  /** Bumped whenever the log is replaced, so late responses for the old log are dropped. */
  private generation = 0;

  constructor() {
    effect(() => {
      const id = this.id();
      const agent = this.agent();
      const hideNoise = this.hideNoise();
      const open = Number(this.e());
      this.api.revision();
      untracked(() => void this.reload(id, agent, hideNoise, Number.isInteger(open) ? open : (this.selected()?.id ?? null)));
    });
  }

  private async reload(id: string, agent: string, hideNoise: boolean, locate: number | null): Promise<void> {
    const generation = ++this.generation;
    this.requested = new Set([0]);
    this.loadError.set(false);
    try {
      const page = await this.api.events(id, { agent, hideNoise, offset: 0, limit: PAGE, locate: locate ?? undefined });
      if (generation !== this.generation) return;
      const rows: (EventRow | undefined)[] = new Array(page.total).fill(undefined);
      page.items.forEach((row, i) => (rows[i] = row));
      this.rows.set(rows);

      const index = page.located ?? null;
      if (locate === null || index === null || index >= page.total) {
        this.selected.set(null);
        this.scrollTo(0);
        return;
      }
      await this.ensureRange(index, index + 1);
      if (generation !== this.generation) return;
      const row = this.rows()[index];
      this.selected.set(row?.id === locate ? row : null);
      this.scrollTo(index);
    } catch {
      if (generation === this.generation) this.loadError.set(true);
    }
  }

  /** Loads the pages covering [start, end) that have not been requested yet. */
  private async ensureRange(start: number, end: number): Promise<void> {
    const generation = this.generation;
    const first = Math.floor(start / PAGE);
    const last = Math.floor(Math.max(start, end - 1) / PAGE);
    const pending: Promise<void>[] = [];
    for (let page = first; page <= last; page++) {
      if (this.requested.has(page)) continue;
      this.requested.add(page);
      pending.push(
        this.api
          .events(this.id(), { agent: this.agent(), hideNoise: this.hideNoise(), offset: page * PAGE, limit: PAGE })
          .then((res) => {
            if (generation !== this.generation) return;
            const rows = this.rows().slice();
            res.items.forEach((row, i) => (rows[res.offset + i] = row));
            this.rows.set(rows);
          })
          .catch(() => {
            // Let a later scroll retry this page.
            if (generation === this.generation) this.requested.delete(page);
          }),
      );
    }
    await Promise.all(pending);
  }

  protected onScroll(): void {
    const range = this.viewport()?.getRenderedRange();
    if (range) void this.ensureRange(range.start, range.end);
  }

  private scrollTo(index: number): void {
    // The viewport learns the new row count on the next render.
    afterNextRender(
      () => {
        const viewport = this.viewport();
        if (!viewport) return;
        const offset = index * ROW_HEIGHT - viewport.getViewportSize() / 3;
        viewport.scrollToOffset(Math.max(0, offset));
      },
      { injector: this.injector },
    );
  }

  protected select(row: EventRow): void {
    this.selected.set(row);
  }

  /** Selects an event by id, loading and scrolling to it when it is not on screen. */
  protected async jumpTo(eventId: number): Promise<void> {
    const loaded = this.rows().findIndex((row) => row?.id === eventId);
    if (loaded !== -1) {
      this.selected.set(this.rows()[loaded] ?? null);
      this.scrollTo(loaded);
      return;
    }
    const generation = this.generation;
    const page = await this.api.events(this.id(), {
      agent: this.agent(),
      hideNoise: this.hideNoise(),
      offset: 0,
      limit: 1,
      locate: eventId,
    });
    const index = page.located ?? null;
    if (generation !== this.generation || index === null) return;
    await this.ensureRange(index, index + 1);
    const row = this.rows()[index];
    if (row?.id === eventId) {
      this.selected.set(row);
      this.scrollTo(index);
    }
  }

  protected onKey(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      this.selected.set(null);
      return;
    }
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    const current = this.selected();
    if (!step || !current) return;
    event.preventDefault();
    const rows = this.rows();
    const next = rows[rows.findIndex((row) => row?.id === current.id) + step];
    if (!next) return;
    this.selected.set(next);

    const viewport = this.viewport();
    if (!viewport) return;
    const top = rows.indexOf(next) * ROW_HEIGHT;
    const scrolled = viewport.measureScrollOffset();
    if (top < scrolled) viewport.scrollToOffset(top);
    else if (top + ROW_HEIGHT > scrolled + viewport.getViewportSize()) {
      viewport.scrollToOffset(top + ROW_HEIGHT - viewport.getViewportSize());
    }
  }

  /** Tool targets are mostly absolute paths; inside the project the relative path is what differs. */
  protected preview(row: EventRow): string {
    return row.kind === 'tool_use' ? fmt.shortPath(row.preview, this.detail.value()?.cwd ?? null) : row.preview;
  }

  protected rowFlags(row: EventRow): string {
    const labels = row.flags.map((flag) => FLAG_LABELS[flag]).filter(Boolean);
    return labels.join(', ');
  }

  protected failed(row: EventRow): boolean {
    return row.isError || row.resultError;
  }

  protected trackRow(index: number, row: EventRow | undefined): number {
    return row?.id ?? -index - 1;
  }
}
