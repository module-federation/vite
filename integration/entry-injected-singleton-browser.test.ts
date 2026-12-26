import type { Page } from '@playwright/test';
import { describe, expect, it } from 'vitest';
import { isRollupChunk } from './helpers/assertions';
import { createFederationTest } from './helpers/federation';
import { pkg } from './helpers/workspace';

const INDEX_HTML =
  '<!doctype html><div id="app"></div><script type="module" src="/entry.js"></script>';

function vue(owner: 'host' | 'remote') {
  return pkg(
    'vue',
    { version: '3.5.13', type: 'module', exports: './index.js' },
    {
      'index.js': `
        globalThis.__vueEvaluations ??= [];
        globalThis.__vueEvaluations.push('${owner}-vue-local-fallback');
        export const provider = '${owner}-vue-local-fallback';
      `,
    }
  );
}

function recordRequests(page: Page, origin: string) {
  const requests: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin === origin) requests.push(url.pathname);
  });
  return requests;
}

describe('entry-injected singleton fallback browser loading', () => {
  it('uses the host vue without fetching or evaluating the remote fallback, and loads it standalone', async () => {
    const { app, open } = await createFederationTest();
    const shared = { vue: { singleton: true, requiredVersion: '^3.5.0', strictVersion: false } };
    const remote = await app({
      files: {
        ...vue('remote'),
        'index.html': INDEX_HTML,
        'exposed-module.js': `import { provider } from 'vue'; export const render = () => provider;`,
        'entry.js': `import { render } from './exposed-module.js';
          document.querySelector('#app').textContent = render();`,
      },
      federation: {
        name: 'remote',
        exposes: { './Module': './exposed-module.js' },
        hostInitInjectLocation: 'entry',
        shareStrategy: 'version-first',
        shared,
      },
    });
    const localVueChunks = remote.output
      .filter(isRollupChunk)
      .filter(({ code }) => code.includes('remote-vue-local-fallback'))
      .map(({ fileName }) => `/${fileName}`);
    expect(localVueChunks.length).toBeGreaterThan(0);
    const host = await app({
      files: {
        ...vue('host'),
        'index.html': INDEX_HTML,
        'entry.js': `
          import { provider } from 'vue';
          import('remote/Module').then(({ render }) => {
            document.querySelector('#app').textContent = provider + ' / ' + render();
          });
        `,
      },
      remotes: { remote },
      federation: {
        name: 'host',
        hostInitInjectLocation: 'entry',
        shareStrategy: 'version-first',
        shared,
      },
    });

    let remoteRequests: string[] = [];
    const hosted = await open(host, (page) => {
      remoteRequests = recordRequests(page, remote.origin);
    });
    await hosted.waitFor(() => document.querySelector('#app')?.textContent?.includes(' / '));
    expect(await hosted.page.locator('#app').textContent()).toBe(
      'host-vue-local-fallback / host-vue-local-fallback'
    );
    expect(hosted.pageErrors).toEqual([]);
    const hostedEvaluations = await hosted.page.evaluate(
      () => (globalThis as any).__vueEvaluations
    );

    let standaloneRequests: string[] = [];
    const standalone = await open(remote, (page) => {
      standaloneRequests = recordRequests(page, remote.origin);
    });
    await standalone.waitFor(() =>
      document.querySelector('#app')?.textContent?.includes('remote-vue')
    );
    expect(standalone.pageErrors).toEqual([]);
    expect(standaloneRequests.some((request) => localVueChunks.includes(request))).toBe(true);
    expect(await standalone.page.evaluate(() => (globalThis as any).__vueEvaluations)).toEqual([
      'remote-vue-local-fallback',
    ]);

    expect(remoteRequests.filter((request) => localVueChunks.includes(request))).toEqual([]);
    expect(hostedEvaluations).toEqual(['host-vue-local-fallback']);
  }, 60_000);

  it('skips the installed remote Vue when hosted and hydrates with it standalone', async () => {
    const { app, open } = await createFederationTest();
    const remote = await app({
      nodeModules: 'examples/vite-vite/vite-remote/node_modules',
      files: {
        'index.html':
          '<!doctype html><div id="app"><span>server content</span></div><script type="module" src="/entry.js"></script>',
        'entry.js': `
        import { createSSRApp, h } from 'vue';
        import { createMemoryHistory, createRouter } from 'vue-router';
        const router = createRouter({
          history: createMemoryHistory(),
          routes: [{ path: '/', component: { render: () => h('span', 'server content') } }],
        });
        const serverNode = document.querySelector('#app span');
        const app = createSSRApp({
          mounted() {
            window.__hydrationProbe = {
              reused: serverNode === document.querySelector('#app span'),
              text: document.querySelector('#app span')?.textContent,
              routePath: router.currentRoute.value.fullPath,
            };
          },
          render() { return h('span', 'server content'); },
        });
        app.use(router);
        router.push('/').then(() => router.isReady()).then(() => app.mount('#app'));
      `,
        'exposed-module.js': `export { createSSRApp } from 'vue'; export { createRouter } from 'vue-router';`,
      },
      federation: {
        name: 'vueHydrationRemote',
        exposes: { './Module': './exposed-module.js' },
        hostInitInjectLocation: 'entry',
        shared: {
          vue: { singleton: true, requiredVersion: '^3.4.0' },
          'vue-router': { singleton: true, requiredVersion: '^4.0.0' },
        },
      },
    });
    const remoteVueChunks = remote.output
      .filter(isRollupChunk)
      .filter(({ fileName }) => fileName.includes('__prebuild__'))
      .map(({ fileName }) => `/${fileName}`);
    expect(remoteVueChunks.length).toBe(2);
    const host = await app({
      nodeModules: 'examples/vite-vite/vite-host/node_modules',
      files: {
        'index.html': INDEX_HTML,
        'entry.js': `
        import { createSSRApp } from 'vue';
        import { createRouter } from 'vue-router';
        import('remote/Module').then(({ createSSRApp: remoteCreateSSRApp, createRouter: remoteCreateRouter }) => {
          window.__hostVueProbe = {
            sameProvider: remoteCreateSSRApp === createSSRApp,
            sameRouterProvider: remoteCreateRouter === createRouter,
          };
          document.querySelector('#app').textContent = 'hosted';
        });
      `,
      },
      remotes: { remote },
      federation: {
        name: 'vueHost',
        hostInitInjectLocation: 'entry',
        shareStrategy: 'version-first',
        shared: {
          vue: { singleton: true, requiredVersion: '^3.4.0', strictVersion: false },
          'vue-router': { singleton: true, requiredVersion: '^4.0.0', strictVersion: false },
        },
      },
    });

    let remoteRequests: string[] = [];
    const hosted = await open(host, (page) => {
      remoteRequests = recordRequests(page, remote.origin);
    });
    await hosted.waitFor(() => (window as any).__hostVueProbe !== undefined);
    expect(hosted.pageErrors).toEqual([]);
    expect(await hosted.page.evaluate(() => (window as any).__hostVueProbe)).toEqual({
      sameProvider: true,
      sameRouterProvider: true,
    });
    expect(remoteRequests.filter((request) => remoteVueChunks.includes(request))).toEqual([]);

    let standaloneRequests: string[] = [];
    const standalone = await open(remote, (page) => {
      standaloneRequests = recordRequests(page, remote.origin);
    });
    await standalone.waitFor(() => (window as any).__hydrationProbe !== undefined);
    expect(standalone.pageErrors).toEqual([]);
    expect(await standalone.page.evaluate(() => (window as any).__hydrationProbe)).toEqual({
      reused: true,
      text: 'server content',
      routePath: '/',
    });
    expect(
      standaloneRequests.filter((request) => remoteVueChunks.includes(request)).sort()
    ).toEqual([...remoteVueChunks].sort());
  }, 60_000);
});
