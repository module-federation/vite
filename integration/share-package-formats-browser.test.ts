import { describe, expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { pkg, type Files } from './helpers/workspace';

const countLoads = `globalThis.loads = (globalThis.loads ?? 0) + 1;`;

const kit = (manifest: object): Files => ({
  ...pkg(
    'kit',
    { version: '1.0.0', dependencies: { helper: '1.0.0' }, ...manifest },
    {
      'esm.mjs': `import helper from 'helper'; ${countLoads}
        export const format = helper.esm; export default () => format;`,
      'commonjs.js': `const helper = require('helper'); ${countLoads}
        module.exports = () => helper.commonjs;
        module.exports.format = helper.commonjs;`,
    }
  ),
  ...pkg('helper', {}, { 'index.js': `module.exports = { esm: 'ESM', commonjs: 'CommonJS' };` }),
});

const importOnly = { types: './esm.d.ts', import: './esm.mjs' };
const importAndRequire = {
  import: { types: './esm.d.mts', default: './esm.mjs' },
  require: { types: './commonjs.d.ts', default: './commonjs.js' },
};

interface Setup {
  manifest: object;
  share?: string;
  imported?: string;
}

const packages: { type: string; loaded: string; setups: Record<string, Setup> }[] = [
  {
    type: 'ESM',
    loaded: 'ESM',
    setups: {
      'an import condition': { manifest: { exports: { '.': importOnly } } },
      'a default condition': { manifest: { exports: { '.': { default: './esm.mjs' } } } },
      'a module field': { manifest: { module: 'esm.mjs' } },
      'a subpath': { manifest: { exports: { './text': importOnly } }, share: 'kit/text' },
      'all subpaths shared': {
        manifest: { exports: { './text': importOnly } },
        share: 'kit/',
        imported: 'kit/text',
      },
    },
  },
  {
    type: 'CommonJS',
    loaded: 'CommonJS',
    setups: {
      'a main field': { manifest: { main: 'commonjs.js' } },
      'a default condition': { manifest: { exports: { '.': { default: './commonjs.js' } } } },
      'a subpath': { manifest: {}, share: 'kit/commonjs' },
    },
  },
  {
    type: 'mixed',
    loaded: 'ESM',
    setups: {
      'an import and a require condition': { manifest: { exports: { '.': importAndRequire } } },
      'an import and a default condition': {
        manifest: { exports: { '.': { import: './esm.mjs', default: './commonjs.js' } } },
      },
      'a main and a module field': { manifest: { main: 'commonjs.js', module: 'esm.mjs' } },
      'a subpath': { manifest: { exports: { './text': importAndRequire } }, share: 'kit/text' },
    },
  },
];

describe.each([
  ['build', 'app'],
  ['dev', 'devApp'],
] as const)('%s', (_mode, serve) => {
  describe.each(packages)('$type package', ({ loaded, setups }) => {
    it.each(Object.entries(setups))(
      'with %s: host and remote share one copy',
      async (_setup, { manifest, share = 'kit', imported = share }) => {
        const { open, [serve]: start } = await createFederationTest();
        const shared = { [share]: { singleton: true } };
        const files = {
          ...kit(manifest),
          'formats.js': `import kit, { format } from '${imported}';
            export const formats = [format, kit()];`,
        };
        const remote = await start({
          files: { ...files, 'main.js': '' },
          federation: { name: 'remote', exposes: { './formats': './formats.js' }, shared },
        });
        const host = await start({
          files: {
            ...files,
            'main.js': `import { formats } from './formats.js';
              import('remote/formats').then((remote) => {
                document.body.textContent = [...formats, ...remote.formats].join();
              });`,
          },
          federation: { name: 'host', shared },
          remotes: { remote },
        });

        const { page, waitFor } = await open(host);
        await waitFor(() => document.body.innerText);

        expect(await page.innerText('body')).toBe([loaded, loaded, loaded, loaded].join());
        expect(await page.evaluate('loads')).toBe(1);
      },
      30_000
    );
  });

  it('shares an ESM package that only a dependency installs', async () => {
    const { open, [serve]: start } = await createFederationTest();
    const nestedKit = Object.entries(kit({ exports: importOnly })).map(([file, content]) => [
      `node_modules/ui/${file}`,
      content,
    ]);
    const host = await start({
      files: {
        'package.json': JSON.stringify({ name: 'host', dependencies: { ui: '1.0.0' } }),
        ...pkg(
          'ui',
          { type: 'module', main: 'index.js', dependencies: { kit: '1.0.0' } },
          { 'index.js': `export { format } from 'kit';` }
        ),
        ...Object.fromEntries(nestedKit),
        'main.js': `import { format } from 'ui'; document.body.textContent = format;`,
      },
      federation: { name: 'host', shared: ['kit'] },
    });

    const { page, waitFor } = await open(host);
    await waitFor(() => document.body.innerText);

    expect(await page.innerText('body')).toBe('ESM');
  }, 30_000);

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
