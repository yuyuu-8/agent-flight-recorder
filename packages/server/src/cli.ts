#!/usr/bin/env node
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { defaultDbPath, defaultTranscriptRoot, Indexer, openDb } from '@afr/core';
import { buildServer } from './server.ts';

const HELP = `Agent Flight Recorder: browse Claude Code sessions locally.

Usage:
  afr [serve]   index new transcript data, then start the viewer
  afr index     index only

Options:
  --root <dir>  transcripts directory (default: ~/.claude/projects)
  --db <file>   index database (default: ~/.cache/agent-flight-recorder/index.db)
  --port <n>    port for the viewer (default: 4317)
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
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    fail(`${(err as Error).message}\n\n${HELP}`);
  }
  const { values, positionals } = parsed;
  const command = positionals[0] ?? 'serve';
  if (values.help) return void console.log(HELP);
  if (command !== 'serve' && command !== 'index') fail(`Unknown command "${command}".\n\n${HELP}`);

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

  // The built web app sits next to the compiled CLI in the published package, in the workspace otherwise.
  const webDir = join(import.meta.dirname, '..', '..', 'web', 'dist', 'web', 'browser');
  const app = await buildServer({ db, indexer, transcriptRoot: root, webDir, live: true });
  try {
    await app.listen({ host: '127.0.0.1', port });
  } catch (err) {
    fail((err as NodeJS.ErrnoException).code === 'EADDRINUSE' ? `Port ${port} is in use. Pass --port to pick another.` : String(err));
  }
  console.log(`Viewer: http://localhost:${port}`);
}

await main();
