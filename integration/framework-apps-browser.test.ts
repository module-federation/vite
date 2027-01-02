import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { build, version, type Plugin } from 'vite';
import { expect, it, onTestFinished } from 'vitest';
import { serveDirectory } from './helpers/browser';
import { bundledDev, createFederationTest, createViteConfig } from './helpers/federation';
import { createWorkspace, pkg, writeFiles } from './helpers/workspace';

const packageJson = (dependencies: Record<string, string>) =>
  JSON.stringify({ name: 'app', type: 'module', dependencies });

const kit = pkg('kit', { version: '1.0.0' }, { 'index.js': `export const text = 'shared';` });

// These frameworks are not installed here. The tests contain the files and plugins that matter.

it.each(['html', 'entry'] as const)('starts a prerendered SvelteKit page (%s)', async (inject) => {
  const { open } = await createFederationTest();
  const { createProject } = await createWorkspace();
  const root = await createProject('app', {
    files: {
      ...kit,
      'package.json': packageJson({ '@sveltejs/kit': '2.0.0' }),
      'index.html': '<head></head>',
      'start.js': `import { text } from 'kit';
        export const start = (app, element) => { element.textContent = text; };`,
    },
  });
  // Like adapter-static, which writes the pages when the build of Vite is done.
  const adapter: Plugin = {
    name: 'adapter-static',
    async writeBundle(_, bundle) {
      const start = Object.values(bundle).find(({ name }) => name === 'start');
      await writeFiles(root, {
        'build/blog/post.html': `<body><div><script>
            {
              const element = document.currentScript.parentElement;
              Promise.all([import("../${start!.fileName}"), {}]).then(([kit, app]) => {
                kit.start(app, element);
              });
            }
          </script></div></body>`,
      });
    },
  };
  await build(
    createViteConfig({
      root,
      federation: { name: 'app', shared: ['kit'], hostInitInjectLocation: inject },
      viteConfig: {
        plugins: [adapter],
        build: {
          outDir: 'build',
          rollupOptions: {
            input: { index: path.join(root, 'index.html'), start: path.join(root, 'start.js') },
            preserveEntrySignatures: 'strict',
          },
        },
      },
    })
  );
  const page = path.join(root, 'build/blog/post.html');
  await expect.poll(() => readFile(page, 'utf8')).toContain('initHost');
  const server = await serveDirectory(path.join(root, 'build'));
  onTestFinished(() => server.close());

  const { waitFor } = await open({ origin: `${server.origin}/blog/post.html` });

  await waitFor(() => document.body.innerText === 'shared');
});

// Vite 5 cannot load a package with these exports on the server, even without federation.
it.skipIf(Number.parseInt(version) < 6)(
  'renders a Nuxt page with a shared vue on the server and in the browser in dev',
  async () => {
    const { devApp, open } = await createFederationTest();
    const files = pkg(
      'vue',
      { version: '3.5.0', exports: { node: './index.mjs', default: './browser.mjs' } },
      {
        'index.mjs': `export * from './index.js';`,
        'index.js': `exports.h = (text) => text;`,
        'browser.mjs': `export const h = (text) => text;`,
      }
    );
    const shared = { vue: { singleton: true } };
    const remote = await devApp({
      files: {
        ...files,
        'main.js': '',
        'title.js': `import { h } from 'vue'; export const title = h('remote');`,
      },
      federation: { name: 'remote', exposes: { './title': './title.js' }, shared },
    });
    let root: string;
    // Nuxt resolves every import of vue from the app itself, so that there is only one copy.
    const vuePackages: Plugin = {
      name: 'nuxt:vue-packages',
      enforce: 'pre',
      configResolved: (config) => void (root = config.root),
      resolveId: {
        order: 'pre',
        handler(source, importer, options) {
          if (source !== 'vue' || importer?.includes('/node_modules/vue/')) return;
          return this.resolve(source, `${root}/index.html`, { ...options, skipSelf: true });
        },
      },
    };
    const host = await devApp({
      files: {
        ...files,
        'page.js': `import { h } from 'vue'; export const page = h('host');`,
        'main.js': `import { page } from './page.js';
          import('remote/title').then(({ title }) => { document.body.innerText = [page, title]; });`,
      },
      federation: { name: 'host', shared },
      remotes: { remote },
      viteConfig: { plugins: [vuePackages], ssr: { noExternal: ['vue'] } },
    });

    expect(await host.server.ssrLoadModule('/page.js')).toMatchObject({ page: 'host' });
    const { waitFor } = await open(host);
    await waitFor(() => document.body.innerText === 'host,remote');
  }
);

it('runs the browser entry of Vinext with shared packages', async () => {
  const { app, open } = await createFederationTest();
  const modules: Record<string, string> = {
    // The browser entries that Vinext and its plugin for React Server Components generate.
    'virtual:vite-rsc/entry-browser': `import 'virtual:vite-rsc/remove-duplicate-server-css';
      import { text } from 'kit';
      document.body.innerText += text;`,
    'virtual:vite-rsc/remove-duplicate-server-css': `import React from 'react';
      document.body.innerText += React.version;`,
  };
  const vinext: Plugin = {
    name: 'vinext',
    resolveId: (id) => (id in modules ? `\0${id}` : undefined),
    load: (id) => modules[id.slice(1)],
  };
  const page = await app({
    files: {
      ...kit,
      ...pkg('react', { version: '19.0.0' }, { 'index.js': `export const version = '19.0.0';` }),
      'package.json': packageJson({ vinext: '1.0.0' }),
      'main.js': `import 'virtual:vite-rsc/entry-browser';`,
    },
    federation: { name: 'app', shared: ['kit'] },
    viteConfig: { plugins: [vinext] },
  });

  const { waitFor } = await open(page);

  await waitFor(() => document.body.innerText === '19.0.0shared');
});

// Like React Router and SvelteKit, whose pages import the built routes directly.
it.skipIf(bundledDev).each(['html', 'entry'] as const)(
  'runs modules that the page imports before federation is ready (%s)',
  async (inject) => {
    const { app, open } = await createFederationTest();
    const shared = { kit: { singleton: true } };
    const remote = await app({
      files: { 'main.js': '', 'title.js': `export const title = 'remote';` },
      federation: { name: 'remote', exposes: { './title': './title.js' } },
    });
    const framework: Plugin = {
      name: 'framework',
      async writeBundle({ dir }, bundle) {
        const [client, route] = ['client', 'route'].map(
          (name) => Object.values(bundle).find((chunk) => chunk.name === name)!.fileName
        );
        await writeFiles(dir!, {
          'index.html': `<body><script type="module">import '/${route}'; import('/${client}');</script>`,
        });
      },
    };
    const host = await app({
      remove: ['index.html'],
      files: {
        ...kit,
        'route.js': `import { text } from 'kit';
          const upperCase = text.toUpperCase();
          export const open = async () => {
            const { page } = await import('./page.js?chunk=page');
            document.body.innerText = upperCase + page;
          };`,
        'page.js': `import { title } from 'remote/title'; export const page = title.toUpperCase();`,
        'client.js': `import { open } from './route.js'; open();`,
      },
      federation: { name: 'host', shared, hostInitInjectLocation: inject },
      remotes: { remote },
      viteConfig: {
        plugins: [framework],
        build: {
          rollupOptions: {
            input: { client: '/client.js', route: '/route.js' },
            preserveEntrySignatures: 'exports-only',
          },
        },
      },
    });

    const { waitFor } = await open(host);

    await waitFor(() => document.body.innerText === 'SHAREDREMOTE');
  }
);

// Both frameworks serve an entry that is not in the bundle, so they do not work in bundled dev yet.
it.skipIf(bundledDev).each([
  ['Nuxt', 'nuxt', 'dist/app/entry.async.js'],
  ['SvelteKit', '@sveltejs/kit', 'src/runtime/client/entry.js'],
])('starts %s in dev after its shared packages are ready', async (_framework, name, entry) => {
  const { devApp, open } = await createFederationTest();
  const remote = await devApp({
    files: { ...kit, 'main.js': '', 'title.js': `export { text as title } from 'kit';` },
    federation: { name: 'remote', exposes: { './title': './title.js' }, shared: ['kit'] },
  });
  // Renders the page on the server, without an index.html.
  const framework: Plugin = {
    name: 'framework',
    configureServer: (server) => () => {
      server.middlewares.use((_request, response) => {
        response.setHeader('Content-Type', 'text/html');
        response.end(
          `<body><script type="module" src="/node_modules/${name}/${entry}?v=1"></script>`
        );
      });
    },
  };
  const host = await devApp({
    remove: ['index.html'],
    files: {
      ...kit,
      ...pkg(
        name,
        { type: 'module' },
        {
          [entry]: `import('/node_modules/${name}/client.js');`,
          'client.js': `import { text } from 'kit';
            const upperCase = text.toUpperCase();
            import('/app.js').then(({ render }) => render(upperCase));`,
        }
      ),
      'app.js': `export const render = (text) => import('remote/title').then(({ title }) => {
        document.body.innerText = [text, title];
      });`,
    },
    federation: { name: 'host', shared: ['kit'] },
    remotes: { remote },
    viteConfig: { appType: 'custom', plugins: [framework] },
  });

  const { waitFor } = await open(host);

  await waitFor(() => document.body.innerText === 'SHARED,shared');
});
