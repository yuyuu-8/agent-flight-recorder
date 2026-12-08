import { ChangeDetectionStrategy, Component, computed, inject, input, resource } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { SearchHit } from '@afr/api';
import { Api } from '../api';
import * as fmt from '../fmt';
import { kindLabel } from '../session/kinds';

interface SnippetPart {
  text: string;
  match: boolean;
}

/** The server wraps matched terms in \u0001 … \u0002; split on those instead of trusting HTML. */
function splitSnippet(snippet: string): SnippetPart[] {
  return snippet
    .split(/(\u0001[^\u0002]*\u0002)/)
    .filter(Boolean)
    .map((part) => (part.startsWith('\u0001') ? { text: part.slice(1, -1), match: true } : { text: part, match: false }));
}

@Component({
  selector: 'app-search-page',
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let query = q() ?? '';
    @if (!query) {
      <p class="empty">Type a query in the search box above. Every word must match; the last one matches as a prefix.</p>
    } @else if (hits.error()) {
      <p class="empty err">Search failed. Is the server running?</p>
    } @else if (results(); as list) {
      <p class="muted summary">
        {{ list.length === 200 ? 'First 200 matches' : list.length + (list.length === 1 ? ' match' : ' matches') }}
        for “{{ query }}”, newest first
      </p>
      @for (hit of list; track hit.eventId) {
        <a class="hit" [routerLink]="['/s', hit.sessionId]" [queryParams]="{ e: hit.eventId, a: hit.agentId }">
          <div class="meta">
            <span class="kind">{{ label(hit) }}</span>
            <span class="session">{{ hit.sessionTitle }}</span>
            <span class="muted">{{ fmt.dayTime(hit.ts) }}</span>
          </div>
          <div class="snippet">
            @for (part of hit.parts; track $index) {
              @if (part.match) {
                <mark>{{ part.text }}</mark>
              } @else {
                {{ part.text }}
              }
            }
          </div>
        </a>
      } @empty {
        <p class="empty">Nothing matches “{{ query }}”.</p>
      }
    } @else {
      <p class="empty">Searching…</p>
    }
  `,
  styles: `
    :host {
      display: block;
      max-width: 980px;
      margin: 0 auto;
      padding: 16px;
    }
    .summary {
      margin: 0 0 12px;
    }
    .hit {
      display: block;
      padding: 8px 12px;
      margin-bottom: 6px;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
    }
    .hit:hover {
      border-color: var(--accent);
    }
    .meta {
      display: flex;
      gap: 10px;
      align-items: baseline;
      font-size: 12px;
    }
    .kind {
      color: var(--tool);
      font-family: var(--mono);
    }
    .session {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 500;
    }
    .snippet {
      margin-top: 4px;
      font-family: var(--mono);
      font-size: 12px;
      overflow-wrap: anywhere;
    }
    mark {
      background: var(--mark);
      color: inherit;
      border-radius: 2px;
    }
  `,
})
export class SearchPage {
  readonly q = input<string>();

  private readonly api = inject(Api);
  protected readonly fmt = fmt;

  protected readonly hits = resource({
    params: () => ({ q: this.q()?.trim() ?? '', revision: this.api.revision() }),
    loader: ({ params }) => (params.q ? this.api.search(params.q) : Promise.resolve([])),
  });

  protected readonly results = computed(() => this.hits.value()?.map((hit) => ({ ...hit, parts: splitSnippet(hit.snippet) })));

  protected label(hit: SearchHit): string {
    return kindLabel(hit.kind, hit.toolName, null);
  }
}
