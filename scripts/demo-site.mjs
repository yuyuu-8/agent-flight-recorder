#!/usr/bin/env node
// Builds the static demo: the web app in its `demo` configuration plus a snapshot of
// everything the API would answer for the made-up sessions of scripts/demo-data.mjs.
//
//   node --conditions=development scripts/demo-site.mjs     (npm run demo:site)
//
// The site is left in packages/web/dist/demo/browser.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as core from '../packages/core/src/index.ts';
import { createReviewService } from '../packages/server/src/review.ts';

const root = join(import.meta.dirname, '..');
const site = join(root, 'packages', 'web', 'dist', 'demo', 'browser');
const tmp = mkdtempSync(join(tmpdir(), 'afr-demo-'));

try {
  execFileSync(process.execPath, [join(root, 'scripts', 'demo-data.mjs'), join(tmp, 'projects')], { stdio: 'inherit' });
  const db = core.openDb(':memory:');
  await new core.Indexer(db).indexAll(join(tmp, 'projects'));
  const reviews = createReviewService({ db, dir: join(tmp, 'reviews') });

  const sessions = core.listSessions(db, { limit: 500 }).items;
  const data = {
    projects: core.listProjects(db),
    sessions,
    filterText: {},
    detail: {},
    timeline: {},
    analysis: {},
    steps: {},
    review: {},
    events: {},
    bodies: {},
    contexts: {},
    blobs: {},
    fts: [],
  };
  const exports = {};

  for (const { id } of sessions) {
    data.detail[id] = core.getSession(db, id);
    data.timeline[id] = core.getTimeline(db, id);
    data.analysis[id] = core.getAnalysis(db, id);
    data.steps[id] = core.getSteps(db, id);
    data.review[id] = await reviews.estimate(id);
    data.events[id] = core.listEvents(db, id, { agent: 'all', limit: 1000 }).items;
    exports[id] = core.exportSessionHtml(db, id, { redact: true });
    for (const event of data.events[id]) {
      data.bodies[event.id] = await core.getEventBody(db, event.id);
      const context = core.getContextAt(db, event.id);
      if (!context) continue;
      data.contexts[event.id] = context;
      for (const message of context.messages) {
        const key = `${context.fileId}/${message.hash}`;
        if (message.source !== 'blob' || data.blobs[key]) continue;
        const blob = core.getContextBlob(db, context.fileId, message.hash);
        if (blob) data.blobs[key] = blob;
      }
    }
  }
  for (const row of db
    .prepare(
      `SELECT coalesce(custom_title, '') || ' ' || coalesce(ai_title, '') || ' ' || coalesce(first_prompt, '') || ' ' ||
              coalesce(cwd, '') || ' ' || coalesce(git_branch, '') || ' ' || id AS text, id FROM sessions`,
    )
    .all()) {
    data.filterText[row.id] = row.text;
  }
  data.fts = db
    .prepare(
      `SELECT e.id AS eventId, e.session_id AS sessionId,
              coalesce(s.custom_title, s.ai_title, s.first_prompt, '(no prompt)') AS sessionTitle,
              s.project_dir AS projectDir, e.agent_id AS agentId, e.ts, e.kind, e.tool_name AS toolName, f.text
       FROM events_fts f JOIN events e ON e.id = f.rowid JOIN sessions s ON s.id = e.session_id`,
    )
    .all();
  db.close();

  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npm, ['run', 'build', '-w', '@afr/web', '--', '--configuration', 'demo', '--base-href', './'], { cwd: root, stdio: 'inherit' });

  writeFileSync(join(site, 'demo-data.json'), JSON.stringify(data));
  writeFileSync(join(site, '.nojekyll'), '');
  for (const [id, html] of Object.entries(exports)) {
    const file = join(site, 'api', 'sessions', id, 'export');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, html);
  }
  console.log(`Demo site: ${site} (${sessions.length} sessions, ${Object.keys(data.bodies).length} events)`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
