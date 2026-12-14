import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  eventIndex,
  exportSessionHtml,
  getAnalysis,
  getContextAt,
  getContextBlob,
  getEventBody,
  getSession,
  getSteps,
  getTimeline,
  listEvents,
  listProjects,
  listSessions,
  search,
  type Indexer,
  type SessionSort,
} from '@afr/core';
import { IndexQueue, watchTranscripts } from './live.ts';
import { ReviewError, type ReviewService } from './review.ts';

export interface ServerOptions {
  db: DatabaseSync;
  indexer: Indexer;
  transcriptRoot: string;
  /** Directory with the built web app; the API still works without it. */
  webDir?: string;
  /** Index transcripts as they grow and push updates to connected viewers. */
  live?: boolean;
  /** Model-written session reviews; the routes answer 404 without it. */
  reviews?: ReviewService;
}

type Query = Record<string, string | undefined>;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function int(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isInteger(n) ? n : undefined;
}

export async function buildServer(opts: ServerOptions): Promise<FastifyInstance> {
  const { db, indexer } = opts;
  const app = Fastify({ logger: false });

  // Transcripts hold prompts, code and secrets. The server binds to loopback,
  // and this check stops a web page from reaching it through DNS rebinding.
  // The Origin check covers WebSockets, which browsers let any page open to localhost.
  app.addHook('onRequest', async (req, reply) => {
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    const origin = req.headers.origin;
    const originHost = origin ? (URL.parse(origin)?.hostname ?? '') : null;
    const originOk = originHost === null || LOCAL_HOSTS.has(originHost);
    if (!LOCAL_HOSTS.has(host) || !originOk) return reply.code(403).send({ error: 'This server only answers on localhost.' });
  });

  const queue = new IndexQueue();
  await app.register(fastifyWebsocket);
  app.get('/api/live', { websocket: true }, (socket) => {
    socket.on('error', () => undefined);
  });
  if (opts.live) {
    const stop = watchTranscripts(opts.transcriptRoot, indexer, queue, (update) => {
      const message = JSON.stringify(update);
      for (const client of app.websocketServer.clients) {
        if (client.readyState === client.OPEN) client.send(message);
      }
    });
    app.addHook('onClose', async () => stop());
  }

  app.get('/api/projects', async () => listProjects(db));

  app.get('/api/sessions', async (req) => {
    const q = req.query as Query;
    return listSessions(db, {
      project: q['project'],
      q: q['q'],
      sort: q['sort'] as SessionSort | undefined,
      limit: int(q['limit']),
      offset: int(q['offset']),
    });
  });

  app.get('/api/sessions/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    return getSession(db, id) ?? reply.code(404).send({ error: 'Session not found.' });
  });

  app.get('/api/sessions/:id/timeline', async (req, reply) => {
    const { id } = req.params as { id: string };
    return getTimeline(db, id) ?? reply.code(404).send({ error: 'Session not found.' });
  });

  app.get('/api/sessions/:id/analysis', async (req, reply) => {
    const { id } = req.params as { id: string };
    return getAnalysis(db, id) ?? reply.code(404).send({ error: 'Session not found.' });
  });

  app.get('/api/sessions/:id/steps', async (req, reply) => {
    const { id } = req.params as { id: string };
    return getSteps(db, id) ?? reply.code(404).send({ error: 'Session not found.' });
  });

  app.get('/api/sessions/:id/export', async (req, reply) => {
    const { id } = req.params as { id: string };
    const html = exportSessionHtml(db, id, { redact: (req.query as Query)['redact'] !== '0' });
    if (html === null) return reply.code(404).send({ error: 'Session not found.' });
    return reply
      .header('content-type', 'text/html; charset=utf-8')
      .header('content-disposition', `attachment; filename="session-${id.replace(/[^A-Za-z0-9-]/g, '').slice(0, 8)}.html"`)
      .send(html);
  });

  app.get('/api/sessions/:id/events', async (req) => {
    const { id } = req.params as { id: string };
    const q = req.query as Query;
    const filter = { agent: q['agent'], hideNoise: q['hideNoise'] === '1' };
    const result = listEvents(db, id, { ...filter, limit: int(q['limit']), offset: int(q['offset']) });
    const locate = int(q['locate']);
    return locate === undefined ? result : { ...result, located: eventIndex(db, id, locate, filter) };
  });

  app.get('/api/events/:id/body', async (req, reply) => {
    const id = int((req.params as { id: string }).id);
    const body = id === undefined ? null : await getEventBody(db, id);
    return body ?? reply.code(404).send({ error: 'Event not found, or its transcript changed since indexing.' });
  });

  app.get('/api/sessions/:id/ai-review', async (req, reply) => {
    const { id } = req.params as { id: string };
    return (await opts.reviews?.estimate(id)) ?? reply.code(404).send({ error: 'Session not found.' });
  });

  // Sends a digest of the session to the Claude API, so it only runs on an explicit request.
  app.post('/api/sessions/:id/ai-review', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return (await opts.reviews?.run(id)) ?? reply.code(404).send({ error: 'Session not found.' });
    } catch (err) {
      if (err instanceof ReviewError) return reply.code(err.status).send({ error: err.message });
      throw err;
    }
  });

  app.get('/api/events/:id/context', async (req, reply) => {
    const id = int((req.params as { id: string }).id);
    const context = id === undefined ? null : getContextAt(db, id);
    return context ?? reply.code(404).send({ error: 'This transcript has no request log.' });
  });

  app.get('/api/context/:fileId/:hash', async (req, reply) => {
    const { fileId, hash } = req.params as { fileId: string; hash: string };
    const file = int(fileId);
    const blob = file === undefined ? null : getContextBlob(db, file, hash);
    return blob ?? reply.code(404).send({ error: 'Message not found, or its transcript changed since indexing.' });
  });

  app.get('/api/search', async (req) => {
    const q = req.query as Query;
    return search(db, q['q'] ?? '', int(q['limit']));
  });

  let reindexing: Promise<unknown> | null = null;
  app.post('/api/reindex', async () => {
    reindexing ??= queue.run(() => indexer.indexAll(opts.transcriptRoot)).finally(() => (reindexing = null));
    return reindexing;
  });

  if (opts.webDir && existsSync(join(opts.webDir, 'index.html'))) {
    await app.register(fastifyStatic, { root: opts.webDir });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found.' });
      return reply.sendFile('index.html'); // client-side routes
    });
  }

  return app;
}
