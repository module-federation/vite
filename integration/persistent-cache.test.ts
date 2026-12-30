import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { Rollup } from 'vite';
import * as vite from 'vite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getBuildOutput, type FederationOptions } from './helpers/build';
import { createWorkspace, pkg, writeFiles, type Files } from './helpers/workspace';

type Options = Partial<FederationOptions>;

const manifest = { version: '1.0.0', type: 'module', main: 'index.js' };

const app: Files = {
  'index.html': '<script type="module" src="/main.js"></script>',
  'main.js': `import './src/page.js'; import('./src/lazy.js');`,
  'src/page.js': `
    import { one } from 'lib';
    import { widget } from 'widgets';
    import { Button } from 'shop/Button';
    import './plain.js';
    console.log(one, widget, Button);`,
  'src/plain.js': `import('shop/Nav').then(console.log);`,
  'src/lazy.js': `
    import * as ui from 'ui';
    import { Nav } from 'shop/Nav';
    import 'theme';
    import './other.js';
    import('shop/Cart').then((cart) => console.log(cart, Nav, ui.render));`,
  'src/other.js': `console.log('other');`,
  ...pkg('lib', manifest, {
    'index.js': `export const one = 'one'; export const two = 'two';`,
  }),
  ...pkg(
    'widgets',
    { ...manifest, peerDependencies: { lib: '^1.0.0' } },
    { 'index.js': `export { two as widget } from 'lib';` }
  ),
  ...pkg('ui', manifest, { 'index.js': `export const render = 1;` }, 'packages'),
  ...pkg('theme', manifest, { 'index.js': `console.log('theme');` }, 'packages'),
};

const remotes = {
  shop: { type: 'module', name: 'shop', entry: 'http://localhost/remoteEntry.js' },
};
const version = { version: '1.0.0', requiredVersion: '^1.0.0' };
const shared = { lib: version, ui: version };
const host = { remotes, shared };
const entryHost = { ...host, hostInitInjectLocation: 'entry' as const };
const treeShaken = {
  remotes,
  shared: { ...shared, lib: { ...version, treeShaking: { mode: 'runtime-infer' as const } } },
};

const setups: Record<string, Options | Options[]> = {
  host,
  'host that is initialized in its entry': entryHost,
  remote: { ...host, filename: 'remoteEntry.js', exposes: { './page': './src/page.js' } },
  'project with consume-only shares': {
    remotes,
    shared: { ...shared, lib: { import: false, requiredVersion: '*' } },
  },
  'project with tree-shaken shares': treeShaken,
  'project with two federation instances': [
    host,
    {
      name: 'second',
      filename: 'second.js',
      shared: { lib: version },
      exposes: { './a': './src/plain.js' },
    },
  ],
};

// The order of the remotes in the manifest differs between builds.
function getComparableContent(file: Rollup.OutputChunk | Rollup.OutputAsset) {
  if (file.type === 'chunk') return file.code;
  if (!/^mf-.*\.json$/.test(file.fileName)) return file.source;
  const { remotes, ...stats } = JSON.parse(String(file.source));
  return { ...stats, remotes: new Set(remotes) };
}

async function createApp({ files = {}, input }: { files?: Files; input?: string } = {}) {
  const { createProject } = await createWorkspace();
  const root = await createProject('app', {
    files: { ...app, ...files },
    links: { ui: 'packages/ui', theme: 'packages/theme' },
  });

  async function build(config: Options | Options[], cache: false | { dir: string }) {
    const { federation } = await import('../src/index');
    const transformed: string[] = [];
    const { output } = getBuildOutput(
      await vite.build({
        root,
        logLevel: 'silent',
        build: {
          write: false,
          minify: false,
          target: 'esnext',
          rolldownOptions: { experimental: { cache } },
        } as vite.BuildOptions,
        plugins: [
          [config]
            .flat()
            .map((options) => federation({ name: 'app', dts: false, manifest: true, ...options })),
          {
            name: 'test:framework-input',
            options: (options) => (input ? { ...options, input: path.join(root, input) } : null),
          },
          {
            name: 'test:transformed-files',
            transform: {
              cache: true,
              filter: { id: /\/src\/\w+\.js$/ },
              handler(_code: string, id: string) {
                transformed.push(path.basename(id));
              },
            },
          } as vite.Plugin,
        ],
      })
    );
    const files = output.map((file) => [file.fileName, getComparableContent(file)]);
    return { files: Object.fromEntries(files), transformed: transformed.sort() };
  }

  return {
    write: (files: Files) => writeFiles(root, files),
    remove: (file: string) => rm(path.join(root, file)),
    build: (config: Options | Options[]) => build(config, { dir: path.join(root, '.cache') }),
    buildWithoutCache: (config: Options | Options[]) => build(config, false),
  };
}

// The plugin keeps its state in modules, so this has the effect of a new process.
const restartProcess = () => vi.resetModules();

async function expectCorrectWarmBuild(
  app: Awaited<ReturnType<typeof createApp>>,
  config: Options | Options[]
) {
  restartProcess();
  const warm = await app.build(config);
  restartProcess();
  const uncached = await app.buildWithoutCache(config);
  expect(warm.files).toEqual(uncached.files);
  return warm;
}

describe.skipIf(!('rolldownVersion' in vite))('persistent cache', () => {
  beforeEach(restartProcess);

  it.each(Object.entries(setups))('restores a %s', async (_, config) => {
    const app = await createApp();

    const cold = await app.build(config);
    const warm = await expectCorrectWarmBuild(app, config);

    expect(cold.files).toEqual(warm.files);
    expect(cold.transformed).toEqual(['lazy.js', 'other.js', 'page.js', 'plain.js']);
    expect(warm.transformed).toEqual([]);
  });

  it('restores a build of a process that built before', async () => {
    const app = await createApp();
    await app.buildWithoutCache(host);
    await app.build(host);

    await expectCorrectWarmBuild(app, host);
  });

  describe('updates the build when', () => {
    it('a module uses another export of a tree-shaken share', async () => {
      const app = await createApp();
      await app.build(treeShaken);

      await app.write({ 'src/page.js': `import { two } from 'lib'; console.log(two);` });
      await expectCorrectWarmBuild(app, treeShaken);
    });

    it('a module no longer uses a remote', async () => {
      const app = await createApp();
      await app.build(host);

      await app.write({ 'src/page.js': `import { one } from 'lib'; console.log(one);` });
      await expectCorrectWarmBuild(app, host);
    });

    it('a module uses another remote module', async () => {
      const app = await createApp();
      await app.build(entryHost);

      await app.write({ 'src/plain.js': `import { Menu } from 'shop/Menu'; console.log(Menu);` });
      await expectCorrectWarmBuild(app, entryHost);
    });

    it('a shared workspace package starts to use a package that imports it', async () => {
      const app = await createApp({ files: { 'packages/theme/index.js': `import 'ui';` } });
      await app.build(host);

      await app.write({ 'packages/ui/index.js': `import 'theme'; export const render = 1;` });
      await expectCorrectWarmBuild(app, host);
    });

    it('a package is no longer shared', async () => {
      const app = await createApp();
      await app.build(host);

      await expectCorrectWarmBuild(app, { ...host, shared: { ui: version } });
    });

    it('a new remote has the name of an installed package', async () => {
      const app = await createApp();
      await app.build(host);

      await expectCorrectWarmBuild(app, { ...host, remotes: { ...remotes, theme: remotes.shop } });
    });

    it('a file becomes the entry', async () => {
      const app = await createApp();
      await app.build(entryHost);

      await app.write({ 'index.html': '<script type="module" src="/src/other.js"></script>' });
      await expectCorrectWarmBuild(app, entryHost);
    });

    it('the HTML file is removed', async () => {
      const app = await createApp({
        input: 'main.js',
        files: {
          'index.html': '',
          'main.js': `import './src/page.js'; import { hydrateRoot } from './client.js'; hydrateRoot();`,
          'client.js': `export const hydrateRoot = console.log;`,
        },
      });
      await app.build(entryHost);

      await app.remove('index.html');
      await expectCorrectWarmBuild(app, entryHost);
    });

    it('the hydration moves to another file', async () => {
      const app = await createApp({
        input: 'main.js',
        files: {
          'main.js': `import { hydrateRoot } from './client.js'; hydrateRoot(document);`,
          'client.js': `import './src/page.js'; export const hydrateRoot = console.log;`,
        },
      });
      await app.remove('index.html');
      await app.build(entryHost);

      await app.write({ 'main.js': `import './client.js';` });
      await expectCorrectWarmBuild(app, entryHost);
    });
  });
});
