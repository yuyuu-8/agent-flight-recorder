import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, output, resource } from '@angular/core';
import type { AiReview } from '@afr/api';
import { Api } from '../api';
import * as fmt from '../fmt';

const VERDICTS: Record<AiReview['verdict'], string> = {
  went_well: 'Went well',
  recovered: 'Hit trouble, recovered',
  went_wrong: 'Went wrong',
  unclear: 'Not enough to tell',
};

/** A model's reading of the session, written on request: it costs money and sends data to the API. */
@Component({
  selector: 'app-ai-review',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './ai-review.html',
  styleUrl: './ai-review.scss',
})
export class AiReviewPanel {
  readonly sessionId = input.required<string>();
  /** Current size of the session, to tell when a stored review is out of date. */
  readonly eventCount = input.required<number>();
  readonly jump = output<number>();

  private readonly api = inject(Api);
  protected readonly fmt = fmt;

  protected readonly estimate = resource({
    params: () => this.sessionId(),
    loader: ({ params }) => this.api.aiReview(params),
  });

  /** A review written in this visit; it replaces the stored one. */
  private readonly fresh = linkedSignal<string, AiReview | null>({ source: () => this.sessionId(), computation: () => null });
  protected readonly running = linkedSignal({ source: () => this.sessionId(), computation: () => false });
  protected readonly error = linkedSignal<string, string | null>({ source: () => this.sessionId(), computation: () => null });

  protected readonly review = computed(() => this.fresh() ?? this.estimate.value()?.review ?? null);
  protected readonly verdict = computed(() => {
    const review = this.review();
    return review ? VERDICTS[review.verdict] : '';
  });
  protected readonly stale = computed(() => {
    const review = this.review();
    return !!review && this.eventCount() > review.eventCount;
  });
  /** About four characters to a token: enough to show the order of magnitude before sending. */
  protected readonly tokens = computed(() => Math.ceil((this.estimate.value()?.chars ?? 0) / 4000) * 1000);

  protected async run(): Promise<void> {
    if (this.running()) return;
    const sessionId = this.sessionId();
    this.running.set(true);
    this.error.set(null);
    try {
      const review = await this.api.runAiReview(sessionId);
      if (sessionId === this.sessionId()) this.fresh.set(review);
    } catch (err) {
      if (sessionId !== this.sessionId()) return;
      const message = err instanceof HttpErrorResponse ? (err.error as { error?: string } | null)?.error : null;
      this.error.set(message ?? 'The review failed. Check that the viewer is still running.');
    } finally {
      if (sessionId === this.sessionId()) this.running.set(false);
    }
  }
}
