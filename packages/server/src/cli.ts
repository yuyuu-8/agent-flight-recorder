#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { defaultDbPath, defaultTranscriptRoot, exportSessionHtml, Indexer, openDb } from '@afr/core';
import { createReviewService } from './review.ts';
import { buildServer } from './server.ts';

const HELP = `Agent Flight Recorder: browse Claude Code sessions locally.

Usage:
  afr [serve]   index new transcript data, then start the viewer
  afr index     index only
  afr export <session-id> [-o file.html]
                write one session as a self-contained HTML file

Options:
  --root <dir>  transcripts directory (default: ~/.claude/projects)
  --db <file>   index database (default: ~/.cache/agent-flight-recorder/index.db)
  --port <n>    port for the viewer (default: 4317)
  -o, --out <file>   export: output file (default: session-<id>.html)
  --no-redact   export: keep secrets, e-mail addresses and the home path as they are
  -h, --help    show this help
`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function main(): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        db: { type: 'string' },
        port: { type: 'string' },
        out: { type: 'string', short: 'o' },
        'no-redact': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    fail(`${(err as Error).message}\n\n${HELP}`);
  }
  const { values, positionals } = parsed;
  const command = positionals[0] ?? 'serve';
  if (values.help) return void console.log(HELP);
  if (command !== 'serve' && command !== 'index' && command !== 'export') fail(`Unknown command "${command}".\n\n${HELP}`);

  const port = Number(values.port ?? 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`Invalid port "${values.port}".`);

  const root = values.root ?? defaultTranscriptRoot();
  const dbPath = values.db ?? defaultDbPath();
  const db = openDb(dbPath);
  const indexer = new Indexer(db);

  const tty = process.stderr.isTTY;
  const stats = await indexer.indexAll(root, ({ done, total }) => {
    if (tty) process.stderr.write(`\rIndexing ${done}/${total} transcripts`);
  });
  if (tty) process.stderr.write('\r\x1b[K');
  console.log(
    `Indexed ${stats.indexedFiles} of ${stats.files} transcripts (${stats.newEvents} new events) in ${(stats.ms / 1000).toFixed(1)}s`,
  );
  if (stats.files === 0) console.log(`No transcripts found under ${root}`);
  if (command === 'index') return;

  if (command === 'export') {
    const wanted = positionals[1];
    if (!wanted) fail('Which session? Pass its id, or the first characters of it.');
    const matches = db.prepare(`SELECT id FROM sessions WHERE id LIKE ? ESCAPE '\\' LIMIT 2`).all(
      wanted.replace(/[\\%_]/g, '\\$&') + '%',
    ) as { id: string }[];
    if (matches.length === 0) fail(`No session starts with "${wanted}".`);
    if (matches.length > 1) fail(`More than one session starts with "${wanted}". Pass more of the id.`);
    const id = matches[0]!.id;
    const out = values.out ?? `session-${id.slice(0, 8)}.html`;
    const html = exportSessionHtml(db, id, { redact: !values['no-redact'] })!;
    await writeFile(out, html);
    console.log(`Wrote ${out} (${(html.length / 1024).toFixed(0)} KB)`);
    if (!values['no-redact']) console.log('Secrets are masked by pattern, which can miss things. Read the file before sharing it.');
    return;
  }

  // The built web app sits next to the CLI in the published package, in the web workspace otherwise.
  const packaged = join(import.meta.dirname, 'web');
  const webDir = existsSync(join(packaged, 'index.html')) ? packaged : join(import.meta.dirname, '..', '..', 'web', 'dist', 'web', 'browser');
  const reviews = createReviewService({ db, dir: join(dirname(dbPath), 'reviews') });
  const app = await buildServer({ db, indexer, transcriptRoot: root, webDir, live: true, reviews });
  try {
    await app.listen({ host: '127.0.0.1', port });
  } catch (err) {
    fail((err as NodeJS.ErrnoException).code === 'EADDRINUSE' ? `Port ${port} is in use. Pass --port to pick another.` : String(err));
  }
  console.log(`Viewer: http://localhost:${port}`);
}

await main();
