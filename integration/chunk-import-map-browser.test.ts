import type { Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { build, createBuilder, version } from 'vite';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { serveDirectory } from './helpers/browser';
import { bundledDev, createFederationTest, createViteConfig } from './helpers/federation';
import { createWorkspace, pkg, type Files } from './helpers/workspace';

const [major, minor] = version.split('.').map(Number);
// Bundled dev ignores the option, as Vite only applies it to builds.
const isSupported = !bundledDev && (major > 8 || (major === 8 && minor >= 1));
const chunkImportMap = { build: { chunkImportMap: true } };

type FederationTest = Awaited<ReturnType<typeof createFederationTest>>;
type App = Awaited<ReturnType<FederationTest['app']>>;
type AppOptions = Parameters<FederationTest['app']>[0];

// The expose reaches `shared.js` statically, through a lazy chunk and next to CSS, so the test
// covers static imports, dynamic imports and Vite's preload lists. `shared` is not a constant,
// which Rolldown would inline into the other chunks.
const remoteFiles = (text = 'one'): Files => ({
  'main.js': `import('./src/App.js');`,
  'src/shared.js': `export const shared = [${JSON.stringify(text)}].join();`,
  'src/lazy.css': '.lazy { color: rgb(1, 2, 3); }',
  'src/lazy.js': `
    import './lazy.css';
    import { shared } from './shared.js';
    export const lazy = 'lazy ' + shared;`,
  'src/App.js': `
    import { shared } from './shared.js';
    export const load = async () => {
      const { lazy } = await import('./lazy.js');
      return shared + ', ' + lazy;
    };`,
  'src/other.js': `
    import { shared } from './shared.js';
    export const other = 'other ' + shared;`,
});

const remoteApp = ({
  name = 'remote',
  text,
  federation,
  ...options
}: Partial<AppOptions> & { name?: string; text?: string } = {}): AppOptions => ({
  files: remoteFiles(text),
  viteConfig: chunkImportMap,
  ...options,
  federation: {
    name,
    manifest: true,
    exposes: { './App': './src/App.js', './Other': './src/other.js' },
    ...federation,
  },
});

const showApp = (specifier: string, dataKey = 'result') => `
  import(${JSON.stringify(specifier)})
    .then((module) => module.load())
    .then(
      (text) => { document.body.dataset.${dataKey} = text; },
      (error) => { document.body.dataset.${dataKey} = String(error); }
    );`;

const hostApp = (entry: string, options: Partial<AppOptions> = {}): AppOptions => ({
  files: { 'main.js': showApp('remote/App'), ...options.files },
  viteConfig: options.viteConfig,
  federation: { name: 'host', remotes: { remote: { type: 'module', name: 'remote', entry } } },
});

/** The page of a host whose CSP blocks inline scripts, and so the import map of a remote. */
const blockInlineScripts = ({ origin }: Pick<App, 'origin'>) => `<!doctype html><html><head>
  <meta http-equiv="Content-Security-Policy" content="script-src 'self' ${origin}">
  </head><body><script type="module" src="/main.js"></script></body></html>`;

/** The copies of the chunks, which work without an import map. */
const copiesOf = ({ output }: Pick<App, 'output'>) =>
  output.flatMap(({ type, fileName }) =>
    type === 'asset' && /^assets\/.*\.js$/.test(fileName) ? [fileName] : []
  );

/** Collects the files that a page requests from an origin. */
function recordRequests(page: Page, { origin }: Pick<App, 'origin'>) {
  const files: string[] = [];
  page.on('request', (request) => {
    if (request.url().startsWith(origin)) files.push(request.url().slice(origin.length + 1));
  });
  return files;
}

const contentsOf = ({ output }: Pick<App, 'output'>) =>
  new Map(
    output.map((file) => [
      file.fileName,
      file.type === 'chunk' ? file.code : Buffer.from(file.source).toString(),
    ])
  );

vi.setConfig({ testTimeout: 60_000 });

describe.runIf(isSupported)('build.chunkImportMap', () => {
  async function expectLoaded(
    { open }: FederationTest,
    host: Pick<App, 'origin'>,
    remote: App,
    { text = 'one, lazy one', prepare }: { text?: string; prepare?(page: Page): unknown } = {}
  ) {
    let files: string[] = [];
    const { page, waitFor, pageErrors, consoleErrors } = await open(host, async (page) => {
      files = recordRequests(page, remote);
      await prepare?.(page);
    });
    await waitFor(() => document.body.dataset.result);
    expect(await page.evaluate(() => document.body.dataset.result)).toBe(text);
    expect(pageErrors).toEqual([]);
    return { page, files, consoleErrors };
  }

  it.each(['remoteEntry.js', 'mf-manifest.json'])('loads a remote through %s', async (entry) => {
    const test = await createFederationTest();
    const remote = await test.app(remoteApp());
    const host = await test.app(hostApp(`${remote.origin}/${entry}`));

    const { files, consoleErrors } = await expectLoaded(test, host, remote);
    expect(consoleErrors).toEqual([]);
    expect(new Set(files).size).toBe(files.length);
    expect(copiesOf(remote)).not.toEqual([]);
    expect(files.filter((file) => copiesOf(remote).includes(file))).toEqual([]);
  });

  it('loads copies of the chunks where the page does not accept the import map', async () => {
    const test = await createFederationTest();
    const remote = await test.app(remoteApp());
    const host = await test.app(
      hostApp(`${remote.origin}/remoteEntry.js`, {
        files: { 'index.html': blockInlineScripts(remote) },
      })
    );

    const { files } = await expectLoaded(test, host, remote);
    expect(files.filter((file) => copiesOf(remote).includes(file))).toHaveLength(2);
  });

  it.each(['the import map', 'copies'])(
    'loads chunks with unusual names, and keeps strings that look like files (%s)',
    async (source) => {
      const test = await createFederationTest();
      const remote = await test.app(
        remoteApp({
          files: {
            ...remoteFiles(),
            "src/it's lazy.js": `export * from './lazy.js';`,
            // It has the chunk name of the remote entry, and its data names the entry of the app.
            'src/remoteEntry.js': `
              import { shared } from './shared.js';
              globalThis.names = { 'index.js': 'index.js' };
              export const load = async () => {
                const { lazy } = await import("./it's lazy.js");
                return names[['index', 'js'].join('.')] + ': ' + shared + ', ' + lazy;
              };`,
            'src/plugin.js': `export default () => ({ name: 'plugin', types: { 'index.js': 'js' } });`,
          },
          viteConfig: {
            build: {
              chunkImportMap: true,
              rollupOptions: { output: { entryFileNames: '[name].js' } },
            },
          },
          federation: {
            name: 'remote',
            exposes: { './App': './src/remoteEntry.js' },
            runtimePlugins: ['./src/plugin.js'],
          },
        })
      );
      const host = await test.app(
        hostApp(`${remote.origin}/remoteEntry.js`, {
          files: source === 'copies' ? { 'index.html': blockInlineScripts(remote) } : {},
        })
      );

      const { files } = await expectLoaded(test, host, remote, { text: 'index.js: one, lazy one' });
      const copies = files.filter((file) => copiesOf(remote).includes(decodeURI(file)));
      expect(copies.length > 0).toBe(source === 'copies');
    }
  );

  it('adds the import map with the nonce of the host', async () => {
    const test = await createFederationTest();
    const remote = await test.app(remoteApp());
    const host = await test.app(
      hostApp(`${remote.origin}/remoteEntry.js`, {
        viteConfig: { html: { cspNonce: 'test-nonce' } },
        files: {
          'index.html': `<!doctype html><html><head>
            <meta http-equiv="Content-Security-Policy"
              content="script-src 'nonce-test-nonce' 'strict-dynamic'">
            </head><body><script type="module" src="/main.js"></script></body></html>`,
        },
      })
    );

    const { files, consoleErrors } = await expectLoaded(test, host, remote);
    expect(consoleErrors).toEqual([]);
    expect(files.filter((file) => copiesOf(remote).includes(file))).toEqual([]);
  });

  it.each(['remoteEntry.js', 'nested/remoteEntry-[hash].js'])(
    'changes only the chunk that was edited, and both builds work on one page (%s)',
    async (filename) => {
      const { open, serveFiles } = await createFederationTest();
      const { createProject } = await createWorkspace();
      // Each build replaces the files of the one before, so they have the same origin.
      const buildRemote = async (text: string) => {
        const options = remoteApp({ text, federation: { name: 'remote', filename } });
        const root = await createProject('remote', options);
        const { output } = (await build(createViteConfig({ root, ...options }))) as Pick<
          App,
          'output'
        >;
        return { outDir: path.join(root, 'dist'), output };
      };
      const host = await serveFiles({
        'index.html': `<!doctype html><script type="module">
          window.load = async (entry) => {
            const container = await import(entry);
            await container.init({});
            return (await container.get('./App'))().load();
          };
        </script>`,
      });
      const { page, waitFor } = await open(host);
      await waitFor(() => 'load' in window);
      const load = ({ output }: Pick<App, 'output'>) => {
        const { fileName } = output.find(({ fileName }) => fileName.includes('remoteEntry'))!;
        return page.evaluate(
          (entry) => (window as unknown as { load(entry: string): Promise<string> }).load(entry),
          `${server.origin}/${fileName}?${performance.now()}`
        );
      };

      const before = await buildRemote('one');
      const server = await serveDirectory(before.outDir);
      onTestFinished(() => server.close());
      expect(await load(before)).toBe('one, lazy one');
      const after = await buildRemote('two');
      expect(await load(after)).toBe('two, lazy two');

      const [old, current] = [contentsOf(before), contentsOf(after)];
      const added = after.output.filter(({ fileName }) => !old.has(fileName));
      const chunks = added.flatMap((file) => (file.type === 'chunk' ? [file.name] : []));
      // The other two get a new name because both builds run in one process.
      const ignored = ['remoteEntry', 'hostInit', 'pendingShares'];
      expect(chunks.filter((name) => !ignored.includes(name))).toEqual(['shared']);
      // Hashed files are cached for good, so a name must never get other contents.
      const changed = [...current].flatMap(([file, content]) =>
        old.has(file) && old.get(file) !== content ? [file] : []
      );
      expect(changed.filter((file) => /^(assets|nested)\//.test(file))).toEqual([]);
    }
  );

  it('renames the remote entry when only the single CSS file changes', async () => {
    const { createProject } = await createWorkspace();
    const buildRemote = async (color: string) => {
      // As in a new process: the plugin numbers its instances, which renames other chunks.
      vi.resetModules();
      const helpers = await import('./helpers/federation');
      const files = { ...remoteFiles(), 'src/lazy.css': `.lazy { color: ${color}; }` };
      const root = await createProject('remote', { files });
      const { output } = (await build(
        helpers.createViteConfig({
          root,
          ...remoteApp({
            viteConfig: { build: { chunkImportMap: true, cssCodeSplit: false } },
            federation: {
              name: 'remote',
              filename: 'remoteEntry-[hash].js',
              bundleAllCSS: true,
            },
          }),
        })
      )) as Pick<App, 'output'>;
      return output.flatMap(({ fileName }) =>
        /remoteEntry-|\.css$/.test(fileName) ? fileName : []
      );
    };

    const before = await buildRemote('red');
    expect(before).toHaveLength(2);
    expect(await buildRemote('red')).toEqual(before);
    const after = await buildRemote('blue');
    expect(after.filter((file) => before.includes(file))).toEqual([]);
  });

  it('works when the host and several remotes use it', async () => {
    const test = await createFederationTest();
    const [first, second] = await Promise.all([
      test.app(remoteApp()),
      test.app(remoteApp({ name: 'second', text: 'two' })),
    ]);
    const host = await test.app({
      federation: { name: 'host', shared: {} },
      remotes: { remote: first, second },
      viteConfig: chunkImportMap,
      files: { 'main.js': showApp('remote/App') + showApp('second/App', 'second') },
    });

    let secondFiles: string[] = [];
    const { page, files, consoleErrors } = await expectLoaded(test, host, first, {
      prepare(page) {
        secondFiles = recordRequests(page, second);
      },
    });
    await page.waitForFunction(() => document.body.dataset.second);
    expect(await page.evaluate(() => document.body.dataset.second)).toBe('two, lazy two');
    expect(consoleErrors).toEqual([]);
    expect(files.filter((file) => copiesOf(first).includes(file))).toEqual([]);
    expect(secondFiles.filter((file) => copiesOf(second).includes(file))).toEqual([]);
  });

  it.each(['./', 'https://cdn.test/app/'])('supports `base: %s`', async (base) => {
    const test = await createFederationTest();
    const remote = await test.app(remoteApp({ viteConfig: { ...chunkImportMap, base } }));
    const root = new URL(base, 'https://cdn.test/').href;
    const host = await test.app(hostApp(`${root}mf-manifest.json`));

    const requests: string[] = [];
    const { consoleErrors } = await expectLoaded(test, host, remote, {
      prepare: (page) =>
        page.route(`${root}**`, async (route) => {
          const file = route.request().url().slice(root.length);
          requests.push(file);
          await route.fulfill({
            path: path.join(remote.outDir, file),
            headers: { 'access-control-allow-origin': '*' },
          });
        }),
    });
    expect(consoleErrors).toEqual([]);
    expect(requests).toContain('remoteEntry.js');
    expect(requests.filter((file) => copiesOf(remote).includes(file))).toEqual([]);
  });

  it('works through `varFilename`', async () => {
    const test = await createFederationTest();
    const remote = await test.app(
      remoteApp({ federation: { name: 'remote', varFilename: 'remoteEntry.var.js' } })
    );
    const host = await test.app({
      files: { 'main.js': showApp('remote/App') },
      federation: {
        name: 'host',
        remotes: {
          remote: { type: 'var', name: 'remote', entry: `${remote.origin}/remoteEntry.var.js` },
        },
      },
    });

    const { files, consoleErrors } = await expectLoaded(test, host, remote);
    expect(consoleErrors).toEqual([]);
    expect(files.filter((file) => copiesOf(remote).includes(file))).toEqual([]);
  });

  it('leaves the CSS of manual exposes out of the preloads', async () => {
    const test = await createFederationTest();
    const remote = await test.app(
      remoteApp({
        files: { ...remoteFiles(), 'main.js': '' },
        federation: {
          name: 'remote',
          exposes: { './App': { import: './src/App.js', cssInjection: 'manual' } },
        },
      })
    );
    const host = await test.app(hostApp(`${remote.origin}/remoteEntry.js`));

    const { page } = await expectLoaded(test, host, remote);
    expect(await page.locator('link[rel="stylesheet"]').count()).toBe(0);
  });

  it('keeps one import map in a host with experiments.hostProvidesAllShared', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const test = await createFederationTest();
    const experiments = { hostProvidesAllShared: true };
    const remote = await test.app(remoteApp({ federation: { name: 'remote', experiments } }));
    expect(warn.mock.calls.flat().join('\n')).toContain('`build.chunkImportMap` is ignored');
    warn.mockRestore();

    const host = await test.app({
      files: { 'main.js': showApp('remote/App') },
      viteConfig: chunkImportMap,
      federation: {
        name: 'host',
        remotes: { remote: `${remote.origin}/mf-manifest.json` },
        experiments,
      },
    });
    const html = await readFile(path.join(host.outDir, 'index.html'), 'utf8');
    expect(html.match(/type="importmap"/g)).toHaveLength(1);

    const { consoleErrors } = await expectLoaded(test, host, remote);
    expect(consoleErrors).toEqual([]);
  });

  it.each([
    ['the ssr environment', 'ssr', {}],
    ['another environment', 'worker', {}],
    [
      'a host with experiments.hostProvidesAllShared',
      'ssr',
      { exposes: {}, experiments: { hostProvidesAllShared: true } },
    ],
  ])('builds server output that Node can load for %s', async (_title, environment, federation) => {
    const { createProject } = await createWorkspace();
    const root = await createProject('remote', { files: remoteFiles() });
    const builder = await createBuilder(
      createViteConfig({
        root,
        ...remoteApp({ federation: { name: 'remote', ...federation } }),
        viteConfig: {
          build: {
            chunkImportMap: true,
            rolldownOptions: { experimental: { chunkImportMap: { fileName: 'map.json' } } },
          },
          environments: {
            [environment]: {
              build: {
                outDir: 'dist/server',
                rolldownOptions: {
                  input: 'src/App.js',
                  output: { entryFileNames: 'entry-[name].js' },
                },
              },
            },
          },
        },
      })
    );
    await builder.build(builder.environments.client);
    await builder.build(builder.environments[environment]);

    const load = `import(${JSON.stringify(path.join(root, 'dist/server/entry-App.js'))})
      .then((app) => app.load()).then(console.log)`;
    expect(execFileSync(process.execPath, ['-e', load], { encoding: 'utf8' })).toContain(
      'one, lazy one'
    );
  });

  it('keeps the source maps of renamed chunks', async () => {
    const { app } = await createFederationTest();
    const { output } = await app(
      remoteApp({
        viteConfig: { build: { chunkImportMap: true, sourcemap: true } },
        federation: { name: 'remote', filename: 'remoteEntry-[hash].js' },
      })
    );
    const sources = new Map(
      output.flatMap((file) => (file.type === 'asset' ? [[file.fileName, file.source]] : []))
    );
    const chunks = output.flatMap((file) => (file.type === 'chunk' && file.map ? [file] : []));
    expect(chunks.map(({ name }) => name)).toContain('remoteEntry');
    for (const { fileName, code, map } of chunks) {
      const source = sources.get(`${fileName}.map`);
      expect(source, fileName).toBeDefined();
      expect(JSON.parse(source!.toString()).mappings).toBe(map!.mappings);
      expect(code).toContain(`//# sourceMappingURL=${path.basename(fileName)}.map`);
    }
  });

  it.each(['html', 'entry'] as const)(
    'leaves lazy chunks out of the preloads of the page with %s injection',
    async (hostInitInjectLocation) => {
      const test = await createFederationTest();
      const host = await test.app({
        files: remoteFiles(),
        viteConfig: chunkImportMap,
        federation: {
          name: 'host',
          hostInitInjectLocation,
          remotes: { remote: 'https://remote.test/remoteEntry.js' },
        },
      });
      const html = await readFile(path.join(host.outDir, 'index.html'), 'utf8');
      const preloads = html.match(/<link\b[^>]*rel="modulepreload"[^>]*>/g)?.join('\n');
      expect(html).toMatch(/"[^"]*\/lazy-[^"]+\.js"/);
      expect(preloads).toContain('/hostInit-');
      expect(preloads).not.toMatch(/\/(?:App|lazy)-/);
    }
  );

  it('puts the import map before the modules in a page that only has external scripts', async () => {
    const { app } = await createFederationTest();
    const { outDir } = await app({
      files: {
        'index.html': `<!doctype html><html><head></head><body>
          <script type="module" src="/external.js" vite-ignore></script></body></html>`,
      },
      viteConfig: chunkImportMap,
      federation: {
        name: 'host',
        remotes: { remote: 'http://localhost/remoteEntry.js' },
        hostInitInjectLocation: 'html',
      },
    });
    const html = await readFile(path.join(outDir, 'index.html'), 'utf8');
    const tags = html.match(/type="importmap"|rel="modulepreload"|src="[^"]*"/g)!;
    expect(tags.filter((tag) => tag.includes('importmap'))).toHaveLength(1);
    expect(tags[0]).toBe('type="importmap"');
    expect(tags).toEqual(expect.arrayContaining([expect.stringContaining('hostInit')]));
  });
});

// Every version of Vite: those before 8.1 ignore the option.
it('adds the shares of experiments.hostProvidesAllShared to the import map of the page', async ({
  skip,
}) => {
  // Bundled dev writes no HTML file.
  skip(bundledDev);
  const { app } = await createFederationTest();
  const { outDir } = await app({
    files: {
      'index.html': `<!doctype html><html><head>
        <script type="importmap">{"scopes":{}}</script>
        </head><body><script type="module" src="/main.js"></script></body></html>`,
      'main.js': `import 'shared-lib';`,
      ...pkg(
        'shared-lib',
        { type: 'module', main: 'index.js' },
        { 'index.js': 'export const lib = 1;' }
      ),
    },
    viteConfig: chunkImportMap,
    federation: {
      name: 'host',
      shared: { 'shared-lib': {} },
      experiments: { hostProvidesAllShared: true },
    },
  });
  const html = await readFile(path.join(outDir, 'index.html'), 'utf8');
  const importMaps = [...html.matchAll(/<script type="importmap">(.*?)<\/script>/gs)];
  const imports = Object.assign({}, ...importMaps.map(([, map]) => JSON.parse(map).imports));
  expect(imports['shared-lib']).toMatch(/^\/assets\/.*\.js$/);
});
