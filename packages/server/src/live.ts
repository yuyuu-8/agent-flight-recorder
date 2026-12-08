import { watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { transcriptFromPath, type Indexer } from '@afr/core';

export interface LiveUpdate {
  type: 'session-updated';
  sessionId: string;
  newEvents: number;
}

/**
 * Runs index work one job at a time. The indexer keeps a transaction open
 * across awaits, so two jobs on the same connection must never interleave.
 */
export class IndexQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(job: () => Promise<T>): Promise<T> {
    const result = this.tail.then(job, job);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

/**
 * Watches the transcripts directory and indexes files as Claude Code appends
 * to them. Returns a function that stops watching.
 */
export function watchTranscripts(
  root: string,
  indexer: Indexer,
  queue: IndexQueue,
  onUpdate: (update: LiveUpdate) => void,
): () => void {
  const timers = new Map<string, NodeJS.Timeout>();
  let watcher: FSWatcher;
  try {
    watcher = watch(root, { recursive: true });
  } catch {
    return () => undefined; // no transcripts directory yet, or recursive watching is unsupported here
  }

  const index = (path: string) =>
    queue.run(async () => {
      const file = await transcriptFromPath(root, path);
      if (!file) return;
      const newEvents = await indexer.indexFile(file);
      if (newEvents) onUpdate({ type: 'session-updated', sessionId: file.sessionId, newEvents });
    });

  watcher.on('change', (_event, name) => {
    if (typeof name !== 'string' || !name.endsWith('.jsonl')) return;
    const path = join(root, name);
    // A busy session writes many lines per second; index once it pauses briefly.
    clearTimeout(timers.get(path));
    timers.set(
      path,
      setTimeout(() => {
        timers.delete(path);
        index(path).catch((err) => console.error(`Could not index ${path}:`, err));
      }, 150),
    );
  });
  watcher.on('error', () => undefined);

  return () => {
    watcher.close();
    for (const timer of timers.values()) clearTimeout(timer);
  };
}
