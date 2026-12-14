import { ChangeDetectionStrategy, Component, computed, inject, input, resource } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { Analysis, SessionDetail, Step } from '@afr/api';
import { Api } from '../api';
import * as fmt from '../fmt';
import { alignSteps } from './align';

interface Run {
  detail: SessionDetail;
  analysis: Analysis;
  steps: Step[];
}

interface Metric {
  label: string;
  a: string;
  b: string;
  hint?: string;
}

const MAX_ROWS = 3000;

function tokens(d: SessionDetail): number {
  return d.inputTokens + d.outputTokens + d.cacheReadTokens + d.cacheCreationTokens;
}

function changed(run: Run): string[] {
  return run.detail.files.filter((f) => f.edits + f.writes > 0).map((f) => fmt.shortPath(f.path, run.detail.cwd));
}

@Component({
  selector: 'app-compare-page',
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './compare-page.html',
  styleUrl: './compare-page.scss',
})
export class ComparePage {
  /** Query string: the two session ids. */
  readonly a = input<string>();
  readonly b = input<string>();

  private readonly api = inject(Api);
  protected readonly fmt = fmt;

  private load(id: string): Promise<Run> {
    return Promise.all([this.api.session(id), this.api.analysis(id), this.api.steps(id)]).then(([detail, analysis, steps]) => ({
      detail,
      analysis,
      steps,
    }));
  }

  protected readonly runs = resource({
    params: () => ({ a: this.a(), b: this.b(), revision: this.api.revision() }),
    loader: ({ params }) => (params.a && params.b ? Promise.all([this.load(params.a), this.load(params.b)]) : Promise.resolve(null)),
  });

  protected readonly metrics = computed<Metric[]>(() => {
    const runs = this.runs.value();
    if (!runs) return [];
    const [a, b] = runs;
    const row = (label: string, value: (run: Run) => string, hint?: string): Metric => ({ label, a: value(a), b: value(b), hint });
    const strong = (run: Run) => run.analysis.findings.filter((f) => f.severity > 1).length;
    return [
      row('Span', (r) => fmt.span(r.detail.startedAt, r.detail.endedAt), 'From the first event to the last, pauses included'),
      row('Prompts', (r) => String(r.detail.promptCount)),
      row('Tool calls', (r) => fmt.count(r.detail.toolCount)),
      row('Failed tool calls', (r) => String(r.detail.errorCount)),
      row('Subagents', (r) => String(r.detail.agentCount)),
      row('Files changed', (r) => String(changed(r).length)),
      row('Tokens', (r) => fmt.compact(tokens(r.detail)), 'Cache reads included'),
      row('Output tokens', (r) => fmt.compact(r.detail.outputTokens)),
      row('Cost', (r) => fmt.cost(r.detail.costUsd, r.detail.costEstimated)),
      row('Review signals', (r) => String(strong(r)), 'Minor signals left out'),
      row('Corrections from the user', (r) => String(r.analysis.corrections.length)),
    ];
  });

  protected readonly tools = computed(() => {
    const runs = this.runs.value();
    if (!runs) return [];
    const counts = new Map<string, { a: number; b: number }>();
    runs.forEach((run, i) => {
      for (const tool of run.detail.tools) {
        const entry = counts.get(tool.name) ?? { a: 0, b: 0 };
        entry[i === 0 ? 'a' : 'b'] = tool.calls;
        counts.set(tool.name, entry);
      }
    });
    return [...counts].map(([name, c]) => ({ name, ...c })).sort((x, y) => Math.max(y.a, y.b) - Math.max(x.a, x.b));
  });

  protected readonly files = computed(() => {
    const runs = this.runs.value();
    if (!runs) return [];
    const inA = new Set(changed(runs[0]));
    const inB = new Set(changed(runs[1]));
    return [...new Set([...inA, ...inB])].sort().map((path) => ({ path, a: inA.has(path), b: inB.has(path) }));
  });

  protected readonly aligned = computed(() => {
    const runs = this.runs.value();
    return runs ? alignSteps(runs[0].steps, runs[1].steps) : [];
  });
  protected readonly shownRows = computed(() => this.aligned().slice(0, MAX_ROWS));
  protected readonly shared = computed(() => this.aligned().filter((row) => row.a && row.b).length);
}
