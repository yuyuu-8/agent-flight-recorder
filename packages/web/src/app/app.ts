import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { Router, RouterLink, RouterOutlet } from '@angular/router';
import { Api } from './api';
import { DEMO } from './demo/demo';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <header class="bar">
      <a class="brand" routerLink="/">Agent Flight Recorder</a>
      @if (demo) {
        <a class="demo" href="https://github.com/yuyuu-8/agent-flight-recorder">Demo with made-up sessions · source on GitHub</a>
      }
      <form class="search" role="search" (submit)="search($event, q.value)">
        <input #q type="search" placeholder="Search all sessions" aria-label="Search all sessions" />
      </form>
      <button type="button" [disabled]="api.reindexing()" (click)="api.reindex()">
        {{ api.reindexing() ? 'Reading new data…' : 'Refresh' }}
      </button>
    </header>
    <main><router-outlet /></main>
  `,
  styles: `
    :host {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
      height: 100vh;
    }
    .bar {
      display: flex;
      align-items: center;
      gap: 16px;
      padding: 8px 16px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
    }
    .brand {
      font-weight: 650;
      letter-spacing: -0.01em;
    }
    .demo {
      padding: 2px 8px;
      border: 1px solid var(--border);
      border-radius: 999px;
      color: var(--muted);
      font-size: 12px;
    }
    .search {
      flex: 1;
      max-width: 420px;
      margin-left: auto;
    }
    .search input {
      width: 100%;
    }
    main {
      min-height: 0;
      overflow: auto;
    }
  `,
})
export class App {
  protected readonly api = inject(Api);
  protected readonly demo = inject(DEMO);
  private readonly router = inject(Router);

  protected search(event: Event, q: string): void {
    event.preventDefault();
    if (q.trim()) void this.router.navigate(['/search'], { queryParams: { q: q.trim() } });
  }
}
