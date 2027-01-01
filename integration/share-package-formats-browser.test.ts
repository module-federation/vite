import { rolldownVersion } from 'vite';
import { describe, expect, it } from 'vitest';
import { bundledDev, createFederationTest } from './helpers/federation';
import { nodeModules } from './helpers/react';
import { pkg, type Files } from './helpers/workspace';

const countLoads = `globalThis.loads = (globalThis.loads ?? 0) + 1;`;

const kit = (manifest: object): Files => ({
  ...pkg(
    'kit',
    { version: '1.0.0', dependencies: { 'commonjs-dependency': '1.0.0' }, ...manifest },
    {
      'esm.mjs': `import dependency from 'commonjs-dependency';
        ${countLoads}
        export const format = dependency.esm;
        export default () => format;`,
      'commonjs.js': `${countLoads}
        module.exports = () => 'CommonJS';
        module.exports.format = 'CommonJS';`,
      'compiled.js': `${countLoads}
        Object.defineProperty(exports, '__esModule', { value: true });
        exports.format = 'CommonJS';
        exports.default = () => 'CommonJS';`,
    }
  ),
  ...pkg('commonjs-dependency', {}, { 'index.js': `module.exports = { esm: 'ESM' };` }),
});

const esm = { types: './esm.d.ts', import: './esm.mjs' };
const mixed = { import: './esm.mjs', require: './commonjs.js' };

const packages = [
  { title: 'ESM: import condition', manifest: { exports: { '.': esm } }, loaded: 'ESM' },
  { title: 'ESM: exports without conditions', manifest: { exports: './esm.mjs' }, loaded: 'ESM' },
  { title: 'ESM: module field', manifest: { module: 'esm.mjs' }, loaded: 'ESM' },
  {
    title: 'ESM: subpath',
    manifest: { exports: { './text': esm } },
    share: 'kit/text',
    loaded: 'ESM',
  },
  {
    title: 'ESM: all subpaths',
    manifest: { exports: { './text': esm } },
    share: 'kit/',
    imported: 'kit/text',
    loaded: 'ESM',
  },
  { title: 'CommonJS: main field', manifest: { main: 'commonjs.js' }, loaded: 'CommonJS' },
  {
    title: 'CommonJS: exports without conditions',
    manifest: { exports: './commonjs.js' },
    loaded: 'CommonJS',
  },
  { title: 'CommonJS: compiled from ESM', manifest: { main: 'compiled.js' }, loaded: 'CommonJS' },
  { title: 'CommonJS: subpath', manifest: {}, share: 'kit/commonjs', loaded: 'CommonJS' },
  {
    title: 'mixed: import and require conditions',
    manifest: { exports: { '.': mixed } },
    loaded: 'ESM',
  },
  {
    title: 'mixed: main and module fields',
    manifest: { main: 'commonjs.js', module: 'esm.mjs' },
    loaded: 'ESM',
  },
  {
    title: 'mixed: subpath',
    manifest: { exports: { './text': mixed } },
    share: 'kit/text',
    loaded: 'ESM',
  },
];

describe.each([
  { mode: 'build', serve: 'app' },
  { mode: 'dev', serve: 'devApp' },
] as const)('$mode', ({ serve }) => {
  it.each(packages)(
    'host and remote share one copy of a package ($title)',
    async ({ manifest, share = 'kit', imported = share, loaded }) => {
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
              document.body.textContent = [...formats, ...remote.formats, 'loads', loads].join(' ');
            });`,
        },
        federation: { name: 'host', shared },
        remotes: { remote },
      });

      const { page } = await open(host);

      await expect
        .poll(() => page.innerText('body'), { timeout: 15_000 })
        .toBe(`${loaded} ${loaded} ${loaded} ${loaded} loads 1`);
    },
    30_000
  );

  it('a CommonJS component library in a remote uses the shared React', async () => {
    const { open, [serve]: start } = await createFederationTest();
    const shared = ['react', 'react-dom'];
    const remote = await start({
      nodeModules,
      files: {
        ...pkg(
          'commonjs-ui',
          { peerDependencies: { react: '*' } },
          {
            'index.js': `const { createElement, useState } = require('react');
              exports.Button = () => createElement('button', null, useState('Buy')[0]);`,
          }
        ),
        'main.js': '',
        'button.js': `export { Button } from 'commonjs-ui';`,
      },
      federation: { name: 'remote', exposes: { './Button': './button.js' }, shared },
    });
    const host = await start({
      nodeModules,
      files: {
        'main.js': `import { createElement } from 'react';
          import { createRoot } from 'react-dom/client';
          import('remote/Button').then(({ Button }) => {
            createRoot(document.body).render(createElement(Button));
          });`,
      },
      federation: { name: 'host', shared },
      remotes: { remote },
    });

    const { page } = await open(host);

    await expect.poll(() => page.innerText('body'), { timeout: 15_000 }).toBe('Buy');
  }, 30_000);

  it('shares a package that only a dependency installs', async () => {
    const { open, [serve]: start } = await createFederationTest();
    const host = await start({
      files: {
        ...pkg(
          'ui',
          { type: 'module', main: 'index.js', dependencies: { kit: '1.0.0' } },
          { 'index.js': `export { format } from 'kit';` }
        ),
        ...Object.fromEntries(
          Object.entries(kit({ exports: esm })).map(([file, content]) => [
            `node_modules/ui/${file}`,
            content,
          ])
        ),
        'package.json': JSON.stringify({ name: 'host', dependencies: { ui: '1.0.0' } }),
        'main.js': `import { format } from 'ui'; document.body.textContent = format;`,
      },
      federation: { name: 'host', shared: ['kit'] },
    });

    const { page } = await open(host);

    await expect.poll(() => page.innerText('body'), { timeout: 15_000 }).toBe('ESM');
  }, 30_000);

  it('loads the version of the project, not the one of its workspace', async () => {
    const { open, [serve]: start } = await createFederationTest();
    const version = (version: string) => ({ 'index.mjs': `export const version = '${version}';` });
    const host = await start({
      files: {
        ...pkg('kit', { version: '2.0.0', exports: { import: './index.mjs' } }, version('2.0.0')),
        ...pkg('kit', { version: '1.0.0', main: 'index.mjs' }, version('1.0.0'), '../node_modules'),
        'main.js': `import { version } from 'kit'; document.body.textContent = version;`,
      },
      federation: { name: 'host', shared: ['kit'] },
    });

    const { page } = await open(host);

    await expect.poll(() => page.innerText('body'), { timeout: 15_000 }).toBe('2.0.0');
  }, 30_000);
});

// Builds of Vite 8 and bundled dev turn the shared package into a module, which cannot be called.
it.skipIf(!rolldownVersion || bundledDev)(
  'dev: a CommonJS package can call a shared function',
  async () => {
    const { devApp, open } = await createFederationTest();
    const host = await devApp({
      files: {
        ...kit({ main: 'commonjs.js' }),
        ...pkg('commonjs-user', {}, { 'index.js': `module.exports = require('kit')();` }),
        'main.js': `import text from 'commonjs-user'; document.body.textContent = text;`,
      },
      federation: { name: 'host', shared: ['kit'] },
    });

    const { page } = await open(host);

    await expect.poll(() => page.innerText('body'), { timeout: 15_000 }).toBe('CommonJS');
  },
  30_000
);
