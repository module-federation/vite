import { describe, expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg, type Files } from './helpers/workspace';

const source = `import helper from 'helper'; export const text = helper.text;`;
const helper = pkg('helper', {}, { 'index.js': `module.exports = { text: 'kit' };` });

const createKit = (manifest: object) => ({
  ...pkg(
    'kit',
    { version: '1.0.0', type: 'module', dependencies: { helper: '1.0.0' }, ...manifest },
    { 'es.js': source }
  ),
  ...helper,
});

const importOnly = { types: './es.d.ts', import: './es.js' };

const installedByUi = (files: Files) => ({
  'package.json': JSON.stringify({ name: 'host', dependencies: { ui: '1.0.0' } }),
  ...pkg(
    'ui',
    { type: 'module', main: 'index.js', dependencies: { kit: '1.0.0' } },
    { 'index.js': `export { text } from 'kit';` }
  ),
  ...Object.fromEntries(
    Object.entries(files).map(([file, content]) => [`node_modules/ui/${file}`, content])
  ),
});

const formats: [string, { files: Files; shared?: string; imported?: string }][] = [
  [
    'only has an import condition',
    {
      files: createKit({ exports: { '.': importOnly } }),
    },
  ],
  [
    'only has a module field',
    {
      files: createKit({ module: 'es.js' }),
    },
  ],
  [
    'only has an import condition for a subpath',
    {
      files: createKit({ exports: { './text': importOnly } }),
      shared: 'kit/text',
    },
  ],
  [
    'is shared with all its subpaths',
    {
      files: createKit({ exports: { './text': importOnly } }),
      shared: 'kit/',
      imported: 'kit/text',
    },
  ],
  [
    'is only installed by a dependency',
    {
      files: installedByUi(createKit({ exports: { '.': importOnly } })),
      imported: 'ui',
    },
  ],
];

describe.each(['app', 'devApp'] as const)('%s', (serve) => {
  it.each(formats)(
    'loads a shared package that %s and uses CommonJS',
    async (_format, { files, shared = 'kit', imported = shared }) => {
      const { open, [serve]: start } = await createFederationTest();
      const host = await start({
        files: {
          ...files,
          'main.js': `import { text } from '${imported}'; document.body.textContent = text;`,
        },
        federation: { name: 'host', shared: [shared] },
      });

      const { page, waitFor } = await open(host);
      await waitFor(() => document.body.innerText);

      expect(await page.innerText('body')).toBe('kit');
    },
    30_000
  );

  it('loads the version that the project installs, not the one of its workspace', async () => {
    const { open, [serve]: start } = await createFederationTest();
    const createVersion = (version: string, manifest: object, directory: string) =>
      pkg(
        'kit',
        { version, type: 'module', ...manifest },
        { 'index.js': `export const version = '${version}';` },
        directory
      );
    const host = await start({
      files: {
        ...createVersion('2.0.0', { exports: { import: './index.js' } }, 'node_modules'),
        ...createVersion('1.0.0', { main: 'index.js' }, '../node_modules'),
        'main.js': `import { version } from 'kit'; document.body.textContent = version;`,
      },
      federation: { name: 'host', shared: ['kit'] },
    });

    const { page, waitFor } = await open(host);
    await waitFor(() => document.body.innerText);

    expect(await page.innerText('body')).toBe('2.0.0');
  }, 30_000);
});
