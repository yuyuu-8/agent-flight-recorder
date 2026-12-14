// Assembles the single package that `npx` runs: the CLI with the core bundled in,
// the built web app next to it, and a manifest listing only runtime dependencies.
// Run `npm run build` first; the result lands in ./package.
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

const root = join(import.meta.dirname, '..');
const out = join(root, 'package');
const web = join(root, 'packages', 'web', 'dist', 'web', 'browser');
const read = async (path) => JSON.parse(await readFile(join(root, path), 'utf8'));

if (!existsSync(join(web, 'index.html'))) {
  console.error('The web app is not built. Run `npm run build` first.');
  process.exit(1);
}

const manifest = await read('package.json');
const server = await read('packages/server/package.json');
const dependencies = Object.fromEntries(Object.entries(server.dependencies).filter(([name]) => !name.startsWith('@afr/')));

await rm(out, { recursive: true, force: true });
await mkdir(out);

await build({
  entryPoints: [join(root, 'packages', 'server', 'src', 'cli.ts')],
  outfile: join(out, 'cli.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  conditions: ['development'], // resolve @afr/core to its sources
  external: Object.keys(dependencies),
  legalComments: 'none',
});

await cp(web, join(out, 'web'), { recursive: true });
await cp(join(root, 'README.md'), join(out, 'README.md'));
await cp(join(root, 'LICENSE'), join(out, 'LICENSE'));

await writeFile(
  join(out, 'package.json'),
  JSON.stringify(
    {
      name: manifest.publishName,
      version: manifest.version,
      description: manifest.description,
      license: manifest.license,
      repository: manifest.repository,
      keywords: manifest.keywords,
      type: 'module',
      bin: { afr: 'cli.js', 'agent-flight-recorder': 'cli.js' },
      files: ['cli.js', 'web', 'README.md', 'LICENSE'],
      engines: manifest.engines,
      dependencies,
    },
    null,
    2,
  ) + '\n',
);

console.log(`Packed ${manifest.publishName}@${manifest.version} into ./package`);
