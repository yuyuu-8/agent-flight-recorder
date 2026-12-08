import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import type { MarkKind, Timeline, TimelineCall, TimelineMark } from '@afr/api';
import * as fmt from '../fmt';
import { TimeScale } from './time-scale';

type Category = 'read' | 'edit' | 'shell' | 'agent' | 'other';

const CATEGORY_OF: Record<string, Category> = {
  Read: 'read',
  Grep: 'read',
  Glob: 'read',
  LS: 'read',
  WebFetch: 'read',
  WebSearch: 'read',
  ToolSearch: 'read',
  Edit: 'edit',
  Write: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  Bash: 'shell',
  BashOutput: 'shell',
  KillShell: 'shell',
  Agent: 'agent',
  Task: 'agent',
};

/** Categorical slots in a fixed order, checked for color-vision separation on both surfaces. */
const PALETTE = {
  light: {
    read: '#257de0',
    edit: '#f47230',
    shell: '#00b894',
    agent: '#f2a600',
    other: '#9a9fa8',
    failed: '#dc3c3d',
    text: '#1c1e22',
    muted: '#6a6f78',
    grid: '#e2e2dd',
    band: 'rgba(0, 0, 0, 0.04)',
    window: 'rgba(42, 91, 215, 0.10)',
    windowEdge: '#2a5bd7',
    context: '#257de0',
    contextFill: 'rgba(37, 125, 224, 0.14)',
  },
  dark: {
    read: '#338ced',
    edit: '#e76624',
    shell: '#00a888',
    agent: '#d28e05',
    other: '#6f7580',
    failed: '#eb6263',
    text: '#e4e6ea',
    muted: '#8d939e',
    grid: '#2b2e35',
    band: 'rgba(255, 255, 255, 0.04)',
    window: 'rgba(126, 166, 255, 0.13)',
    windowEdge: '#7ea6ff',
    context: '#338ced',
    contextFill: 'rgba(51, 140, 237, 0.18)',
  },
};

const LEGEND: { key: Category | 'failed'; label: string }[] = [
  { key: 'read', label: 'Read and search' },
  { key: 'edit', label: 'Edit' },
  { key: 'shell', label: 'Shell' },
  { key: 'agent', label: 'Subagent' },
  { key: 'other', label: 'Other tools' },
  { key: 'failed', label: 'Failed' },
];

const MARK_LABELS: Record<MarkKind, string> = {
  prompt: 'Prompt',
  interrupt: 'Interrupted by the user',
  denied: 'Tool call denied',
  compaction: 'Context compacted',
  api_error: 'API error',
  refusal: 'Model refusal',
};

const AXIS_H = 18;
const MARK_H = 14;
const ROW_H = 12;
const ROW_GAP = 3;
const CONTEXT_H = 38;
const MAX_ROWS = 6;
const MIN_SPAN = 5_000;

interface Hover {
  x: number;
  y: number;
  title: string;
  detail: string;
  context: string;
  time: string;
}

export interface TimelinePick {
  eventId: number;
  agentId: string | null;
}

@Component({
  selector: 'app-session-timeline',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './session-timeline.html',
  styleUrl: './session-timeline.scss',
})
export class SessionTimeline {
  readonly sessionId = input.required<string>();
  readonly data = input.required<Timeline>();
  /** Wall-clock range of the log rows currently on screen. */
  readonly visible = input<{ from: number; to: number } | null>(null);
  readonly selectedTs = input<number | null>(null);
  /** Where the review suggests starting to read. */
  readonly hotspotTs = input<number | null>(null);
  readonly pick = output<TimelinePick>();

  protected readonly fmt = fmt;
  protected readonly legend = LEGEND;
  protected readonly hover = signal<Hover | null>(null);
  protected readonly dark = signal(matchMedia('(prefers-color-scheme: dark)').matches);
  protected readonly colors = computed(() => (this.dark() ? PALETTE.dark : PALETTE.light));

  private readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('canvas');
  private readonly width = signal(0);
  /** The part of the scale on screen, in active time. Null shows everything. */
  private readonly view = signal<{ from: number; to: number } | null>(null);
  protected readonly zoomed = computed(() => this.view() !== null);

  private readonly scale = computed(() => {
    const d = this.data();
    const stamps: number[] = [];
    for (const c of d.calls) stamps.push(c.startTs, c.endTs);
    for (const m of d.marks) stamps.push(m.ts);
    for (const c of d.context) stamps.push(c.ts);
    return new TimeScale(stamps);
  });

  protected readonly rows = computed(() => Math.min(MAX_ROWS, Math.max(...this.data().lanes.map((lane) => lane.row)) + 1));
  protected readonly height = computed(() => AXIS_H + MARK_H + this.rows() * (ROW_H + ROW_GAP) + CONTEXT_H + 6);
  protected readonly maxContext = computed(() => this.data().context.reduce((max, c) => Math.max(max, c.tokens), 0));
  protected readonly squeezed = computed(() => this.scale().breaks.length > 0);
  protected readonly summary = computed(() => {
    const d = this.data();
    const failed = d.calls.filter((c) => c.failed).length;
    return `Timeline of ${d.calls.length} tool calls, ${failed} failed, across ${d.lanes.length} agent lanes. The event log below lists the same events.`;
  });

  private readonly categories = computed(() => this.data().toolNames.map((name) => CATEGORY_OF[name] ?? 'other'));
  private drag: { x: number; from: number; to: number; moved: boolean } | null = null;
  private frame = 0;

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const destroyRef = inject(DestroyRef);

    afterNextRender(() => {
      const canvas = this.canvas().nativeElement;
      const observer = new ResizeObserver(() => this.width.set(host.clientWidth));
      observer.observe(host);
      this.width.set(host.clientWidth);

      const scheme = matchMedia('(prefers-color-scheme: dark)');
      const onScheme = () => this.dark.set(scheme.matches);
      scheme.addEventListener('change', onScheme);

      // Zooming must stop the page from scrolling, which a passive listener cannot do.
      const onWheel = (event: WheelEvent) => this.onWheel(event);
      canvas.addEventListener('wheel', onWheel, { passive: false });

      destroyRef.onDestroy(() => {
        observer.disconnect();
        scheme.removeEventListener('change', onScheme);
        canvas.removeEventListener('wheel', onWheel);
        cancelAnimationFrame(this.frame);
      });
    });

    // A new session starts unzoomed; live updates to the same session keep the zoom.
    effect(() => {
      this.sessionId();
      this.view.set(null);
    });

    // When the log scrolls out of the zoomed range, pan after it. Zooming itself must not
    // trigger this, or the timeline would snap back to the log while the reader explores.
    effect(() => {
      const visible = this.visible();
      const view = untracked(() => this.view());
      if (!visible || !view || this.drag) return;
      const center = (this.scale().toV(visible.from) + this.scale().toV(visible.to)) / 2;
      if (center >= view.from && center <= view.to) return;
      const span = view.to - view.from;
      untracked(() => this.setView(center - span / 2, center + span / 2));
    });

    effect(() => {
      this.data();
      this.width();
      this.view();
      this.visible();
      this.selectedTs();
      this.hotspotTs();
      this.colors();
      cancelAnimationFrame(this.frame);
      this.frame = requestAnimationFrame(() => this.draw());
    });
  }

  private range(): { from: number; to: number } {
    return this.view() ?? { from: 0, to: Math.max(this.scale().total, 1) };
  }

  private setView(from: number, to: number): void {
    const total = Math.max(this.scale().total, 1);
    const span = Math.min(Math.max(to - from, Math.min(MIN_SPAN, total)), total);
    const start = Math.min(Math.max(from, 0), total - span);
    this.view.set(span >= total ? null : { from: start, to: start + span });
  }

  private x(ts: number): number {
    const { from, to } = this.range();
    return ((this.scale().toV(ts) - from) / (to - from)) * this.width();
  }

  private rowTop(lane: number): number {
    const row = Math.min(this.data().lanes[lane]?.row ?? 0, MAX_ROWS - 1);
    return AXIS_H + MARK_H + row * (ROW_H + ROW_GAP);
  }

  private draw(): void {
    const canvas = this.canvas().nativeElement;
    const width = this.width();
    const height = this.height();
    if (width === 0) return;
    const ratio = devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const g = canvas.getContext('2d');
    if (!g) return;
    g.scale(ratio, ratio);

    const d = this.data();
    const c = this.colors();
    const scale = this.scale();
    const { from, to } = this.range();
    const perMs = width / (to - from);
    const lanesBottom = AXIS_H + MARK_H + this.rows() * (ROW_H + ROW_GAP);
    const contextTop = lanesBottom + 4;
    const contextBottom = contextTop + CONTEXT_H - 6;

    // Axis: wall-clock labels at even positions. Even spacing is not even time once idle is squeezed.
    g.font = '10px system-ui, sans-serif';
    g.textBaseline = 'middle';
    g.fillStyle = c.muted;
    const labels = Math.max(2, Math.floor(width / 150));
    for (let i = 0; i < labels; i++) {
      const px = (i / labels) * width;
      const at = scale.toTs(from + px / perMs);
      // Zoomed in far enough, the date stops changing and seconds are what tell labels apart.
      g.fillText(to - from < 30 * 60_000 ? fmt.time(at) : fmt.dayTime(at), px + 4, AXIS_H / 2);
      g.fillStyle = c.grid;
      g.fillRect(px, 0, 1, AXIS_H);
      g.fillStyle = c.muted;
    }
    g.fillStyle = c.grid;
    g.fillRect(0, AXIS_H, width, 1);

    // Squeezed idle stretches.
    g.strokeStyle = c.grid;
    g.setLineDash([2, 3]);
    g.beginPath();
    for (const gap of scale.breaks) {
      const px = Math.round((gap.v - from) * perMs) + 0.5;
      if (px < 0 || px > width) continue;
      g.moveTo(px, AXIS_H);
      g.lineTo(px, lanesBottom);
    }
    g.stroke();
    g.setLineDash([]);

    // Subagent lifetimes as faint bands.
    g.fillStyle = c.band;
    d.lanes.forEach((lane, i) => {
      if (lane.agentId === null) return;
      const x0 = this.x(lane.startTs);
      g.fillRect(x0, this.rowTop(i), Math.max(2, this.x(lane.endTs) - x0), ROW_H);
    });

    // Tool calls. Failed ones are drawn last so a failure is never hidden under a neighbour.
    const categories = this.categories();
    const drawCalls = (failed: boolean) => {
      for (const call of d.calls) {
        if (call.failed !== failed) continue;
        const x0 = this.x(call.startTs);
        const w = Math.max(1.5, this.x(call.endTs) - x0);
        if (x0 > width || x0 + w < 0) continue;
        g.fillStyle = failed ? c.failed : c[categories[call.tool] ?? 'other'];
        g.fillRect(x0, this.rowTop(call.lane), w, ROW_H);
      }
    };
    drawCalls(false);
    drawCalls(true);

    // Context size of the main agent, as a stepped area.
    const max = this.maxContext();
    if (max > 0 && d.context.length > 0) {
      const y = (tokens: number) => contextBottom - (tokens / max) * (contextBottom - contextTop);
      g.beginPath();
      let last = contextBottom;
      d.context.forEach((point, i) => {
        const px = this.x(point.ts);
        if (i === 0) g.moveTo(px, y(point.tokens));
        else g.lineTo(px, last);
        last = y(point.tokens);
        g.lineTo(px, last);
      });
      g.lineTo(width, last);
      g.strokeStyle = c.context;
      g.lineWidth = 1.5;
      g.lineJoin = 'round';
      g.stroke();
      g.lineTo(width, contextBottom);
      g.lineTo(this.x(d.context[0]!.ts), contextBottom);
      g.closePath();
      g.fillStyle = c.contextFill;
      g.fill();
      g.fillStyle = c.grid;
      g.fillRect(0, contextBottom, width, 1);
    }

    // Marks: each kind has its own shape, so none is told apart by color alone.
    const markY = AXIS_H + MARK_H / 2 + 1;
    for (const mark of d.marks) {
      const px = this.x(mark.ts);
      if (px < -6 || px > width + 6) continue;
      this.drawMark(g, mark.kind, px, markY, lanesBottom);
    }

    // The part of the log on screen.
    const visible = this.visible();
    if (visible) {
      const x0 = this.x(visible.from);
      const w = Math.max(3, this.x(visible.to) - x0);
      g.fillStyle = c.window;
      g.fillRect(x0, AXIS_H + 1, w, height - AXIS_H - 1);
      g.fillStyle = c.windowEdge;
      g.fillRect(x0, AXIS_H + 1, w, 2);
    }

    const hotspot = this.hotspotTs();
    if (hotspot !== null) {
      // A flag on a pole: a shape of its own, so it does not rely on color.
      const px = Math.round(this.x(hotspot));
      g.fillStyle = c.failed;
      g.fillRect(px, 2, 1.5, lanesBottom - 2);
      g.beginPath();
      g.moveTo(px + 1.5, 2);
      g.lineTo(px + 10, 6);
      g.lineTo(px + 1.5, 10);
      g.closePath();
      g.fill();
    }

    const selected = this.selectedTs();
    if (selected !== null) {
      g.fillStyle = c.text;
      g.fillRect(Math.round(this.x(selected)), AXIS_H + 1, 1, height - AXIS_H - 1);
    }
  }

  private drawMark(g: CanvasRenderingContext2D, kind: MarkKind, x: number, y: number, bottom: number): void {
    const c = this.colors();
    g.lineWidth = 1.5;
    switch (kind) {
      case 'prompt':
        g.fillStyle = c.text;
        g.beginPath();
        g.moveTo(x - 3.5, y - 4);
        g.lineTo(x + 3.5, y - 4);
        g.lineTo(x, y + 3);
        g.closePath();
        g.fill();
        break;
      case 'compaction':
        g.strokeStyle = c.muted;
        g.setLineDash([4, 3]);
        g.beginPath();
        g.moveTo(Math.round(x) + 0.5, AXIS_H + 2);
        g.lineTo(Math.round(x) + 0.5, bottom + CONTEXT_H);
        g.stroke();
        g.setLineDash([]);
        break;
      case 'denied':
        g.fillStyle = c.failed;
        g.fillRect(x - 3.5, y - 3.5, 7, 7);
        break;
      case 'interrupt':
        g.fillStyle = c.failed;
        g.beginPath();
        g.moveTo(x, y - 5);
        g.lineTo(x + 5, y);
        g.lineTo(x, y + 5);
        g.lineTo(x - 5, y);
        g.closePath();
        g.fill();
        break;
      default:
        g.strokeStyle = c.failed;
        g.beginPath();
        g.moveTo(x - 3.5, y - 3.5);
        g.lineTo(x + 3.5, y + 3.5);
        g.moveTo(x + 3.5, y - 3.5);
        g.lineTo(x - 3.5, y + 3.5);
        g.stroke();
    }
  }

  /** The call or mark under the pointer, with a few pixels of slack so thin marks can be hit. */
  private hit(px: number, py: number): { call?: TimelineCall; mark?: TimelineMark } | null {
    const d = this.data();
    if (py < AXIS_H + MARK_H + 2) {
      let best: TimelineMark | undefined;
      let bestDistance = 7;
      for (const mark of d.marks) {
        const distance = Math.abs(this.x(mark.ts) - px);
        if (distance < bestDistance) {
          best = mark;
          bestDistance = distance;
        }
      }
      return best ? { mark: best } : null;
    }
    let best: TimelineCall | undefined;
    let bestDistance = 4;
    for (const call of d.calls) {
      const top = this.rowTop(call.lane);
      if (py < top - 1 || py > top + ROW_H + 1) continue;
      const x0 = this.x(call.startTs);
      const x1 = Math.max(x0 + 1.5, this.x(call.endTs));
      const distance = px < x0 ? x0 - px : px > x1 ? px - x1 : call.failed ? -1 : 0;
      if (distance < bestDistance) {
        best = call;
        bestDistance = distance;
      }
    }
    return best ? { call: best } : null;
  }

  private contextAt(ts: number): number | null {
    const points = this.data().context;
    let found: number | null = null;
    for (const point of points) {
      if (point.ts > ts) break;
      found = point.tokens;
    }
    return found;
  }

  protected onMove(event: PointerEvent): void {
    const rect = this.canvas().nativeElement.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;

    if (this.drag) {
      const dx = event.clientX - this.drag.x;
      if (Math.abs(dx) > 3) this.drag.moved = true;
      if (this.drag.moved && this.view()) {
        const shift = (dx / this.width()) * (this.drag.to - this.drag.from);
        this.setView(this.drag.from - shift, this.drag.to - shift);
      }
      this.hover.set(null);
      return;
    }

    const { from, to } = this.range();
    const ts = this.scale().toTs(from + (px / this.width()) * (to - from));
    const hit = this.hit(px, py);
    const d = this.data();
    let title = '';
    let detail = '';
    let at = ts;
    if (hit?.call) {
      const call = hit.call;
      const lane = d.lanes[call.lane];
      title = d.toolNames[call.tool] ?? 'tool';
      detail = [
        call.failed ? 'failed' : '',
        call.endTs > call.startTs ? `took ${fmt.duration(call.endTs - call.startTs)}` : '',
        lane?.agentId ? lane.label : '',
      ]
        .filter(Boolean)
        .join(' · ');
      at = call.startTs;
    } else if (hit?.mark) {
      title = MARK_LABELS[hit.mark.kind];
      at = hit.mark.ts;
    }
    const tokens = this.contextAt(at);
    this.hover.set({
      x: Math.min(px + 12, this.width() - 230),
      y: py,
      title,
      detail,
      context: tokens === null ? '' : `Context ${fmt.compact(tokens)} tokens`,
      time: fmt.fullTime(at),
    });
    this.canvas().nativeElement.style.cursor = hit ? 'pointer' : this.view() ? 'grab' : 'default';
  }

  protected onDown(event: PointerEvent): void {
    const { from, to } = this.range();
    this.drag = { x: event.clientX, from, to, moved: false };
    this.canvas().nativeElement.setPointerCapture(event.pointerId);
  }

  protected onUp(event: PointerEvent): void {
    const drag = this.drag;
    this.drag = null;
    if (!drag || drag.moved) return;
    const rect = this.canvas().nativeElement.getBoundingClientRect();
    const hit = this.hit(event.clientX - rect.left, event.clientY - rect.top);
    const target = hit?.call ?? hit?.mark;
    if (target) this.pick.emit({ eventId: target.eventId, agentId: this.data().lanes[target.lane]?.agentId ?? null });
  }

  private onWheel(event: WheelEvent): void {
    event.preventDefault();
    const { from, to } = this.range();
    const span = to - from;
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
      const shift = (event.deltaX / this.width()) * span;
      this.setView(from + shift, to + shift);
      return;
    }
    const rect = this.canvas().nativeElement.getBoundingClientRect();
    const anchor = from + ((event.clientX - rect.left) / this.width()) * span;
    const factor = Math.exp(event.deltaY * 0.004);
    this.setView(anchor - (anchor - from) * factor, anchor + (to - anchor) * factor);
  }

  protected reset(): void {
    this.view.set(null);
  }
}
