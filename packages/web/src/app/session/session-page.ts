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
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { auditTime, filter } from 'rxjs';
import type { EventRow, Finding } from '@afr/api';
import { Api } from '../api';
import * as fmt from '../fmt';
import { Live } from '../live';
import { AiReviewPanel } from './ai-review';
import { EventDetail } from './event-detail';
import { FLAG_LABELS, kindLabel } from './kinds';
import { SessionTimeline, type TimelinePick } from './session-timeline';

const PAGE = 200;
export const ROW_HEIGHT = 26;

@Component({
  selector: 'app-session-page',
  imports: [ScrollingModule, RouterLink, EventDetail, SessionTimeline, AiReviewPanel],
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

  protected readonly timeline = resource({
    params: () => ({ id: this.id(), revision: this.api.revision() }),
    loader: ({ params }) => this.api.timeline(params.id),
  });
  protected readonly hasTimeline = computed(() => {
    const t = this.timeline.value();
    return !!t && t.calls.length + t.marks.length > 0;
  });
  protected readonly analysis = resource({
    params: () => ({ id: this.id(), revision: this.api.revision() }),
    loader: ({ params }) => this.api.analysis(params.id),
  });
  protected readonly showMinor = signal(false);
  protected readonly minorCount = computed(() => (this.analysis.value()?.findings ?? []).filter((f) => f.severity === 1).length);
  protected readonly shownFindings = computed(() => {
    const all = this.analysis.value()?.findings ?? [];
    return this.showMinor() ? all : all.filter((f) => f.severity > 1);
  });

  /** Wall-clock range of the rows on screen, for the timeline's window marker. */
  protected readonly visibleTs = signal<{ from: number; to: number } | null>(null);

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

  /** True once this session has grown while the page was open. */
  protected readonly live = signal(false);

  private requested = new Set<number>();
  /** An event to open once the log for another agent has loaded. */
  private pendingOpen: number | null = null;
  private handledE: string | undefined;
  /** Bumped whenever the log is replaced, so late responses for the old log are dropped. */
  private generation = 0;

  constructor() {
    inject(Live)
      .sessionUpdated.pipe(
        filter((sessionId) => sessionId === this.id()),
        auditTime(400),
        takeUntilDestroyed(),
      )
      .subscribe(() => void this.refreshTail());

    effect(() => {
      const id = this.id();
      untracked(() => this.live.set(false));
      const agent = this.agent();
      const hideNoise = this.hideNoise();
      const e = this.e();
      this.api.revision();
      untracked(() => {
        // The event named in the URL is opened once; later reloads keep the current selection.
        const fromUrl = e !== this.handledE && Number.isInteger(Number(e)) ? Number(e) : null;
        this.handledE = e;
        const locate = this.pendingOpen ?? fromUrl ?? this.selected()?.id ?? null;
        this.pendingOpen = null;
        void this.reload(id, agent, hideNoise, locate);
      });
    });
  }

  /** Appends events that arrived since the log was loaded, following the tail if the reader is at the bottom. */
  private async refreshTail(): Promise<void> {
    const generation = this.generation;
    const viewport = this.viewport();
    const atBottom = !!viewport && viewport.measureScrollOffset('bottom') < ROW_HEIGHT * 2;
    const known = this.rows().length;
    // Refetch from the last page that was incomplete: its rows may have changed too (a call got its result).
    let offset = Math.floor(Math.max(0, known - 1) / PAGE) * PAGE;
    try {
      for (;;) {
        const page = await this.api.events(this.id(), { agent: this.agent(), hideNoise: this.hideNoise(), offset, limit: PAGE });
        if (generation !== this.generation) return;
        const rows = this.rows().slice();
        rows.length = page.total;
        page.items.forEach((row, i) => (rows[offset + i] = row));
        this.requested.add(offset / PAGE);
        this.rows.set(rows);
        offset += PAGE;
        if (offset >= page.total || page.items.length === 0) break;
      }
    } catch {
      return; // the next update will try again
    }
    this.live.set(true);
    this.detail.reload();
    this.timeline.reload();
    this.analysis.reload();
    const selected = this.selected();
    if (selected) this.selected.set(this.rows().find((row) => row?.id === selected.id) ?? selected);
    if (atBottom && this.rows().length > known) this.scrollTo(this.rows().length + 20);
    else this.updateVisible();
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
    const viewport = this.viewport();
    if (!viewport) return;
    const range = viewport.getRenderedRange();
    void this.ensureRange(range.start, range.end).then(() => this.updateVisible());
    this.updateVisible();
  }

  private updateVisible(): void {
    const viewport = this.viewport();
    const rows = this.rows();
    if (!viewport || rows.length === 0) return this.visibleTs.set(null);
    const first = Math.floor(viewport.measureScrollOffset() / ROW_HEIGHT);
    const last = Math.min(rows.length - 1, first + Math.ceil(viewport.getViewportSize() / ROW_HEIGHT));
    const from = rows[first]?.ts;
    const to = rows[last]?.ts;
    if (from !== undefined && to !== undefined) this.visibleTs.set({ from, to });
  }

  protected openFinding(finding: Pick<Finding, 'eventId'> & { agentId?: string | null }): void {
    this.openFromTimeline({ eventId: finding.eventId, agentId: finding.agentId ?? null });
  }

  /** Opens an event picked on the timeline, switching the log to its agent when needed. */
  protected openFromTimeline(pick: TimelinePick): void {
    const agent = this.agent();
    const shown = agent === 'all' || (agent === 'main' ? pick.agentId === null : agent === pick.agentId);
    if (shown) return void this.jumpTo(pick.eventId);
    this.pendingOpen = pick.eventId;
    this.agent.set(pick.agentId ?? 'main');
  }

  private scrollTo(index: number): void {
    // The viewport learns the new row count on the next render.
    afterNextRender(
      () => {
        const viewport = this.viewport();
        if (!viewport) return;
        const offset = index * ROW_HEIGHT - viewport.getViewportSize() / 3;
        viewport.scrollToOffset(Math.max(0, offset));
        this.updateVisible();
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
