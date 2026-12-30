import { rm } from 'node:fs/promises';
import path from 'node:path';
import * as vite from 'vite';
import { describe, expect, it, vi } from 'vitest';
import { getBuildOutput, type FederationOptions } from './helpers/build';
import { createWorkspace, pkg, writeFiles, type Files } from './helpers/workspace';

type Options = Partial<FederationOptions>;

interface Edit {
  config: Options;
  frameworkEntry?: string;
  before?: Files;
  files?: Files;
  remove?: string;
  options?: Options;
}

const esm =
  (index: string, manifest = {}, directory?: string) =>
  (name: string) =>
    pkg(
      name,
      { version: '1.0.0', type: 'module', main: 'index.js', ...manifest },
      { 'index.js': index },
      directory
    );

const app: Files = {
  'index.html': '<script type="module" src="/main.js"></script>',
  'main.js': `import './page.js'; import('./lazy.js');`,
  'other-main.js': `console.log('other');`,
  'page.js': `
    import { one } from 'lib';
    import { widget } from 'widgets';
    import { Button } from 'shop/Button';
    import './plain.js';
    console.log(one, widget, Button);`,
  'lazy.js': `
    import * as ui from 'ui';
    import 'theme';
    import './other-main.js';
    import('shop/Cart').then((cart) => console.log(cart, ui.render));`,
  'plain.js': `console.log('plain');`,
  ...esm(`export const one = 'one'; export const two = 'two';`)('lib'),
  ...esm(`export { two as widget } from 'lib';`, { peerDependencies: { lib: '^1.0.0' } })(
    'widgets'
  ),
  ...esm(`export const render = 1;`, {}, 'packages')('ui'),
  ...esm(`import { render } from 'ui'; console.log(render);`, {}, 'packages')('theme'),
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

const configs: Record<string, Options | Options[]> = {
  host,
  'host that is initialized in its entry': entryHost,
  remote: { ...host, filename: 'remoteEntry.js', exposes: { './page': './page.js' } },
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
      exposes: { './a': './plain.js' },
    },
  ],
};

const edits: Record<string, Edit> = {
  'uses another export of a share': {
    config: treeShaken,
    files: { 'page.js': `import { two } from 'lib'; console.log(two);` },
  },
  'no longer uses a remote': {
    config: host,
    files: { 'page.js': `import { one } from 'lib'; console.log(one);` },
  },
  'uses another remote module': {
    config: entryHost,
    files: { 'plain.js': `import { Menu } from 'shop/Menu'; console.log(Menu);` },
  },
  'has a shared workspace package that starts to use its importer': {
    config: host,
    files: { 'packages/ui/index.js': `import 'theme'; export const render = 1;` },
  },
  'shares fewer packages': { config: host, options: { shared: { ui: version } } },
  'starts at a file that it already used': {
    config: entryHost,
    files: { 'index.html': '<script type="module" src="/other-main.js"></script>' },
  },
  'no longer has an HTML file': {
    config: entryHost,
    frameworkEntry: 'main.js',
    before: {
      'index.html': '',
      'main.js': `import './page.js'; import { hydrateRoot } from './client.js'; hydrateRoot(document);`,
      'client.js': 'export const hydrateRoot = console.log;',
    },
    remove: 'index.html',
  },
};

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value))
    return value.map(sortDeep).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sortDeep(item)]));
}

async function createApp(files: Files = {}) {
  const { createProject } = await createWorkspace();
  const root = await createProject('app', {
    files: { ...app, ...files },
    links: { ui: 'packages/ui', theme: 'packages/theme' },
  });

  async function build(
    config: Options | Options[],
    { cache, frameworkEntry }: { cache?: boolean; frameworkEntry?: string } = {}
  ) {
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
          rolldownOptions: {
            experimental: { cache: cache && { dir: path.join(root, '.cache') } },
          },
        } as vite.BuildOptions,
        plugins: [
          [config]
            .flat()
            .map((options) => federation({ name: 'app', dts: false, manifest: true, ...options })),
          {
            name: 'test:transformed-files',
            options: (options: object) =>
              frameworkEntry ? { ...options, input: path.join(root, frameworkEntry) } : undefined,
            transform: {
              cache: true,
              handler(_code: string, id: string) {
                transformed.push(path.relative(root, id));
              },
            },
          } as vite.Plugin,
        ],
      })
    );
    const files = Object.fromEntries(
      output.map((file) => {
        const content = file.type === 'chunk' ? file.code : file.source;
        // The order of the remotes in a manifest differs between builds.
        const isManifest = /^mf-.*\.json$/.test(file.fileName);
        return [file.fileName, isManifest ? sortDeep(JSON.parse(String(content))) : content];
      })
    );
    return { files, transformed };
  }

  return { root, build };
}

describe.skipIf(!('rolldownVersion' in vite))('persistent cache', () => {
  // A new process has no state of earlier builds.
  const startProcess = () => vi.resetModules();

  it.each(Object.entries(configs))('restores the build of a %s', async (_, config) => {
    const { build } = await createApp();

    startProcess();
    const uncached = await build(config);
    startProcess();
    const cold = await build(config, { cache: true });
    startProcess();
    const warm = await build(config, { cache: true });

    expect(cold.files).toEqual(uncached.files);
    expect(warm.files).toEqual(uncached.files);

    const modules = ['page.js', 'lazy.js', 'plain.js', 'other-main.js'];
    expect(cold.transformed).toEqual(expect.arrayContaining(modules));
    expect(warm.transformed.filter((file) => modules.includes(file))).toEqual([]);
  });

  it('restores a build of a process that built more than once', async () => {
    const { build } = await createApp();

    startProcess();
    const uncached = await build(host);
    await build(host, { cache: true });
    startProcess();
    const warm = await build(host, { cache: true });

    expect(warm.files).toEqual(uncached.files);
  });

  it.each(Object.entries(edits))(
    'updates an app that %s',
    async (_, { config, frameworkEntry, before, files = {}, remove, options }) => {
      const { root, build } = await createApp(before);
      startProcess();
      await build(config, { frameworkEntry, cache: true });

      await writeFiles(root, files);
      if (remove) await rm(path.join(root, remove));
      const edited = { ...config, ...options };

      startProcess();
      const warm = await build(edited, { frameworkEntry, cache: true });
      startProcess();
      const uncached = await build(edited, { frameworkEntry });
      expect(warm.files).toEqual(uncached.files);
    }
  );

  it('initializes the host in another file when the hydration moves to it', async () => {
    const { root, build } = await createApp({
      'main.js': `import { hydrateRoot } from './client.js'; hydrateRoot(document);`,
      'client.js': `import './page.js'; export const hydrateRoot = console.log;`,
    });
    await rm(path.join(root, 'index.html'));
    const options = { frameworkEntry: 'main.js' };
    startProcess();
    await build(entryHost, { ...options, cache: true });

    await writeFiles(root, { 'main.js': `import './client.js';` });

    startProcess();
    const warm = await build(entryHost, { ...options, cache: true });
    startProcess();
    const uncached = await build(entryHost, options);
    expect(warm.files).toEqual(uncached.files);
  });
});
