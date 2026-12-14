import { HttpClient } from '@angular/common/http';
import { inject, Injectable, signal } from '@angular/core';
import type { AiReview, AiReviewEstimate, Analysis, ContextBlob, ContextSnapshot, EventBody, EventPage, ProjectSummary, SearchHit, SessionDetail, SessionPage, SessionSort, Step, Timeline } from '@afr/api';
import { firstValueFrom } from 'rxjs';

export interface SessionQuery {
  project?: string;
  q?: string;
  sort?: SessionSort;
}

export interface EventQuery {
  agent: string;
  hideNoise: boolean;
  offset: number;
  limit: number;
  locate?: number;
}

function params(values: Record<string, string | number | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== '') out[key] = String(value);
  }
  return out;
}

@Injectable({ providedIn: 'root' })
export class Api {
  private readonly http = inject(HttpClient);

  /** Bumped after a reindex; data loaders read it to refetch. */
  readonly revision = signal(0);
  readonly reindexing = signal(false);

  projects(): Promise<ProjectSummary[]> {
    return firstValueFrom(this.http.get<ProjectSummary[]>('/api/projects'));
  }

  sessions(query: SessionQuery): Promise<SessionPage> {
    return firstValueFrom(this.http.get<SessionPage>('/api/sessions', { params: params({ ...query, limit: 500 }) }));
  }

  session(id: string): Promise<SessionDetail> {
    return firstValueFrom(this.http.get<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`));
  }

  events(sessionId: string, query: EventQuery): Promise<EventPage> {
    return firstValueFrom(
      this.http.get<EventPage>(`/api/sessions/${encodeURIComponent(sessionId)}/events`, {
        params: params({ ...query, hideNoise: query.hideNoise ? 1 : 0 }),
      }),
    );
  }

  timeline(sessionId: string): Promise<Timeline> {
    return firstValueFrom(this.http.get<Timeline>(`/api/sessions/${encodeURIComponent(sessionId)}/timeline`));
  }

  analysis(sessionId: string): Promise<Analysis> {
    return firstValueFrom(this.http.get<Analysis>(`/api/sessions/${encodeURIComponent(sessionId)}/analysis`));
  }

  steps(sessionId: string): Promise<Step[]> {
    return firstValueFrom(this.http.get<Step[]>(`/api/sessions/${encodeURIComponent(sessionId)}/steps`));
  }

  body(eventId: number): Promise<EventBody> {
    return firstValueFrom(this.http.get<EventBody>(`/api/events/${eventId}/body`));
  }

  aiReview(sessionId: string): Promise<AiReviewEstimate> {
    return firstValueFrom(this.http.get<AiReviewEstimate>(`/api/sessions/${encodeURIComponent(sessionId)}/ai-review`));
  }

  runAiReview(sessionId: string): Promise<AiReview> {
    return firstValueFrom(this.http.post<AiReview>(`/api/sessions/${encodeURIComponent(sessionId)}/ai-review`, null));
  }

  context(eventId: number): Promise<ContextSnapshot> {
    return firstValueFrom(this.http.get<ContextSnapshot>(`/api/events/${eventId}/context`));
  }

  contextBlob(fileId: number, hash: string): Promise<ContextBlob> {
    return firstValueFrom(this.http.get<ContextBlob>(`/api/context/${fileId}/${encodeURIComponent(hash)}`));
  }

  search(q: string): Promise<SearchHit[]> {
    return firstValueFrom(this.http.get<SearchHit[]>('/api/search', { params: params({ q, limit: 200 }) }));
  }

  async reindex(): Promise<void> {
    if (this.reindexing()) return;
    this.reindexing.set(true);
    try {
      await firstValueFrom(this.http.post('/api/reindex', null));
      this.revision.update((n) => n + 1);
    } finally {
      this.reindexing.set(false);
    }
  }
}
