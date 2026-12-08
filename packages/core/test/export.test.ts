import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { exportSessionHtml, Indexer, openDb, redact } from '../src/index.ts';

describe('redact', () => {
  const cases: [string, string, string][] = [
    ['provider API key', `key ${'sk-' + 'x1'.repeat(14)}`, 'key [secret removed]'],
    ['GitHub token', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', '[secret removed]'],
    ['AWS access key id', 'AKIAIOSFODNN7EXAMPLE', '[secret removed]'],
    ['bearer header', 'Authorization: Bearer abcdefghijklmnop123456', 'Authorization: Bearer [token removed]'],
    ['JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.SflKxwRJSMeKKF2QT4fw', '[token removed]'],
    ['URL credentials', 'postgres://admin:hunter2pass@db.internal:5432/app', 'postgres://admin:[removed]@db.internal:5432/app'],
    ['env assignment', 'DB_PASSWORD=correcthorse', 'DB_PASSWORD=[removed]'],
    ['JSON secret', '"apiKey": "abcdef123456"', '"apiKey": "[removed]"'],
    ['quoted assignment', "const authToken = 'abcdef-123456';", "const authToken = '[removed]';"],
    ['e-mail', 'ping dev@example.com please', 'ping [email removed] please'],
    ['private key', '-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----', '[private key removed]'],
  ];
  for (const [name, input, expected] of cases) {
    it(`masks a ${name}`, () => assert.equal(redact(input), expected));
  }

  it('replaces the home directory, also in project folder names', () => {
    const home = '/Users/sam';
    assert.equal(redact('cd /Users/sam/code && ls', { home }), 'cd ~/code && ls');
    assert.equal(redact('projects/-Users-sam-code/x.jsonl', { home }), 'projects/-~-code/x.jsonl');
    assert.equal(redact('scp /home/alex/key.pem /Users/s…'), 'scp ~/key.pem ~…');
  });

  it('leaves ordinary text alone', () => {
    for (const text of [
      'const token = parse(input); // tokens: 42, password field is required',
      'function login(password: string, token?: AuthToken) {}',
      'max_tokens=128000 and maxTokens: 4096',
    ]) {
      assert.equal(redact(text), text);
    }
  });
});

describe('exportSessionHtml', () => {
  it('renders a self-contained page with review links and masked content', async () => {
    const root = await mkdtemp(join(tmpdir(), 'afr-export-'));
    try {
      await cp(join(import.meta.dirname, 'fixtures', 'projects'), root, { recursive: true });
      const db = openDb(':memory:');
      await new Indexer(db).indexAll(root);
      const id = '11111111-1111-4111-8111-111111111111';

      const html = exportSessionHtml(db, id, { home: '/home/dev' })!;
      assert.match(html, /^<!doctype html>/);
      assert.match(html, /<h1>Fix double discount in cart total<\/h1>/);
      assert.match(html, /Start here/);
      assert.match(html, /The user stopped the agent and redirected it/);
      assert.match(html, /file_path: ~\/shop\/src\/cart\.ts/);
      assert.doesNotMatch(html, /\/home\/dev/);
      assert.doesNotMatch(html, /<script/);
      // every review link points at an event that is in the log
      for (const [, target] of html.matchAll(/href="#(e\d+)"/g)) assert.ok(html.includes(`id="${target}"`));

      assert.match(exportSessionHtml(db, id, { redact: false })!, /\/home\/dev\/shop/);
      assert.equal(exportSessionHtml(db, 'nope'), null);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('escapes markup found in transcripts', () => {
    const db = openDb(':memory:');
    db.exec(`INSERT INTO sessions (id, project_dir, custom_title, event_count) VALUES ('s', 'p', '<img src=x onerror=alert(1)>', 1)`);
    db.exec(
      `INSERT INTO events (session_id, file_id, ts, kind, block_index, preview, text, text_len, byte_offset, byte_len)
       VALUES ('s', 1, 1000, 'user_text', 0, '<b>hi</b>', '<script>alert(1)</script>', 25, 0, 0)`,
    );
    const html = exportSessionHtml(db, 's')!;
    assert.doesNotMatch(html, /<script>|<img/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  });
});
