import { ChangeDetectionStrategy, Component, computed, inject, input, resource, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import { auditTime } from 'rxjs';
import type { SessionSort } from '@afr/api';
import { Api } from '../api';
import * as fmt from '../fmt';
import { Live } from '../live';

const SORTS: { value: SessionSort; label: string }[] = [
  { value: 'recent', label: 'Last active' },
  { value: 'cost', label: 'Cost' },
  { value: 'tokens', label: 'Tokens' },
  { value: 'errors', label: 'Tool errors' },
  { value: 'events', label: 'Events' },
];

@Component({
  selector: 'app-sessions-page',
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './sessions-page.html',
  styleUrl: './sessions-page.scss',
})
export class SessionsPage {
  /** Bound from the query string. */
  readonly project = input<string>();
  readonly q = input<string>();
  readonly sort = input<SessionSort>();

  private readonly api = inject(Api);
  private readonly router = inject(Router);

  protected readonly fmt = fmt;
  protected readonly sorts = SORTS;
  protected readonly activeSort = computed(() => this.sort() ?? 'recent');

  protected readonly projects = resource({
    params: () => this.api.revision(),
    loader: () => this.api.projects(),
  });

  protected readonly sessions = resource({
    params: () => ({ project: this.project(), q: this.q(), sort: this.sort(), revision: this.api.revision() }),
    loader: ({ params }) => this.api.sessions(params),
  });

  constructor() {
    // Running sessions keep growing; refresh the numbers, but not on every single write.
    inject(Live)
      .sessionUpdated.pipe(auditTime(2000), takeUntilDestroyed())
      .subscribe(() => {
        this.sessions.reload();
        this.projects.reload();
      });
  }

  protected readonly totalSessions = computed(() => (this.projects.value() ?? []).reduce((n, p) => n + p.sessionCount, 0));

  /** Sessions ticked for comparison, oldest pick first. Ticking a third drops the oldest. */
  protected readonly picked = signal<readonly string[]>([]);

  protected togglePick(id: string): void {
    this.picked.update((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id].slice(-2)));
  }

  protected compare(): void {
    const [a, b] = this.picked();
    if (a && b) void this.router.navigate(['/compare'], { queryParams: { a, b } });
  }

  protected tokens(s: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number }): number {
    return s.inputTokens + s.outputTokens + s.cacheReadTokens + s.cacheCreationTokens;
  }

  protected setQuery(change: { project?: string | null; q?: string | null; sort?: string | null }): void {
    void this.router.navigate([], { queryParams: change, queryParamsHandling: 'merge', replaceUrl: true });
  }
}
