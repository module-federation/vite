import type { Page } from '@playwright/test';
import { describe, expect, it } from 'vitest';
import { serveDirectory } from './helpers/browser';
import { createFederationTest } from './helpers/federation';

const remoteApp = {
  fixture: 'basic-remote',
  federation: { name: 'remoteApp', exposes: { './Module': './exposed-module.js' } },
};

const hostOptions = {
  name: 'hostApp',
  shareStrategy: 'loaded-first',
  hostInitInjectLocation: 'html',
} as const;

/** A remote whose server is no longer running. */
async function unreachableRemote() {
  const { origin, close } = await serveDirectory(import.meta.dirname);
  await close();
  return { name: 'remote1', type: 'module', entry: `${origin}/remoteEntry.js` };
}

function recordUnhandledRejections(page: Page) {
  return page.addInitScript(() => {
    const target = window as typeof window & { __mfUnhandled: string[] };
    target.__mfUnhandled = [];
    window.addEventListener('unhandledrejection', (event) => {
      target.__mfUnhandled.push(String(event.reason));
    });
  });
}

describe('loaded-first static remote browser bootstrap', () => {
  it('retries a failed deferred remote import without reloading the page', async () => {
    const { app, open } = await createFederationTest();
    const remoteEntry = 'http://localhost:4174/retry-remote.js';
    const host = await app({
      fixture: 'loaded-first-retry-host',
      federation: {
        ...hostOptions,
        remotes: {
          remote1: {
            name: 'remote1',
            entry: remoteEntry,
            type: 'var',
            entryGlobalName: 'retryRemote',
          },
        },
      },
    });

    let available = false;
    let entryRequests = 0;
    const { page, pageErrors, waitFor } = await open(host, (page) =>
      // Use a script container so the browser's failed ESM import cache does
      // not independently prevent the runtime from retrying the request.
      page.route(remoteEntry, async (route) => {
        entryRequests++;
        await route.fulfill({
          status: available ? 200 : 503,
          contentType: 'application/javascript',
          body: available
            ? `globalThis.retryRemote = {
                init() {},
                get() {
                  return () => ({ REMOTE_NAME: 'recovered' });
                },
              };`
            : '',
        });
      })
    );
    await waitFor(() => typeof (window as any).loadRemote === 'function');
    expect(entryRequests).toBe(0);
    const firstError = await page.evaluate(() =>
      (window as any).loadRemote().then(
        () => null,
        (error: Error) => error.message
      )
    );
    expect(firstError).toMatch(/Failed to load script resources|RUNTIME-008/);
    expect(entryRequests).toBe(1);

    available = true;
    await expect(
      page.evaluate(() => (window as any).loadRemote().then((mod: any) => mod.REMOTE_NAME))
    ).resolves.toBe('recovered');
    await expect(
      page.evaluate(() => (window as any).loadRemote().then((mod: any) => mod.REMOTE_NAME))
    ).resolves.toBe('recovered');
    expect(entryRequests).toBe(2);
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it.each([
    ['named', 'loaded-first-static-host'],
    ['namespace', 'loaded-first-namespace-host'],
  ])(
    'evaluates %s static imports after the remote is ready',
    async (_kind, fixture) => {
      const { app, open } = await createFederationTest();
      const remote = await app(remoteApp);
      const host = await app({ fixture, remotes: { remote1: remote }, federation: hostOptions });

      const events: string[] = [];
      const { page, pageErrors, waitFor } = await open(host, async (page) => {
        await recordUnhandledRejections(page);
        page.on('console', (message) => {
          if (message.text() === '__mf_host_entry_evaluated__') events.push('host-entry');
        });
        page.on('response', (response) => {
          if (response.url() === `${remote.origin}/remoteEntry.js`) events.push('remote-response');
        });
      });
      await waitFor(() => document.querySelector('#app')?.textContent === 'remoteApp');

      expect(events.indexOf('remote-response')).toBeGreaterThanOrEqual(0);
      expect(events.indexOf('host-entry')).toBeGreaterThanOrEqual(0);
      expect(events.indexOf('remote-response')).toBeLessThan(events.indexOf('host-entry'));
      expect(pageErrors).toEqual([]);
      await expect(page.evaluate(() => (window as any).__mfUnhandled)).resolves.toEqual([]);
    },
    60_000
  );

  it('resolves a local dynamic import after the remotes its chunk imports statically', async () => {
    const { app, open } = await createFederationTest();
    const remote = await app(remoteApp);
    const host = await app({
      fixture: 'loaded-first-dynamic-boundary-host',
      remotes: { remote1: remote },
      federation: hostOptions,
    });

    const { page, pageErrors, waitFor } = await open(host, recordUnhandledRejections);
    await waitFor(
      () =>
        document.querySelector('#app')?.textContent !== '' ||
        (window as any).__mfUnhandled.length > 0
    );

    // The page also reads the remote binding at module top level, as it evaluates.
    await expect(page.evaluate(() => (window as any).__mfUnhandled)).resolves.toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(await page.locator('#app').textContent()).toBe('remoteApp REMOTEAPP');
  }, 60_000);

  it('resolves a lazy import inside an expose after the remotes its chunk imports statically', async () => {
    const { app, open, serveFiles } = await createFederationTest();
    const remote = await app(remoteApp);
    // The expose itself imports no remote, so get() does not wait for any.
    const container = await app({
      fixture: 'loaded-first-dynamic-boundary-host',
      remotes: { remote1: remote },
      federation: { ...hostOptions, exposes: { './surface': './surface.js' } },
    });
    const host = await serveFiles({
      'index.html': `<!doctype html>
<script type="module">
  try {
    const container = await import(${JSON.stringify(`${container.origin}/remoteEntry.js`)});
    await container.init({});
    const surface = (await container.get('./surface'))();
    window.__result = (await surface.load()).LABEL;
  } catch (error) {
    window.__error = String((error && error.message) || error);
  }
</script>`,
    });

    const { page, pageErrors, waitFor } = await open(host);
    await waitFor(() => '__result' in window || '__error' in window);

    expect(await page.evaluate(() => (window as any).__error)).toBeUndefined();
    expect(pageErrors).toEqual([]);
    expect(await page.evaluate(() => (window as any).__result)).toBe('REMOTEAPP');
  }, 60_000);

  it('rejects a local dynamic import when a remote its chunk imports statically fails', async () => {
    const { app, open } = await createFederationTest();
    const host = await app({
      fixture: 'loaded-first-dynamic-boundary-host',
      federation: { ...hostOptions, remotes: { remote1: await unreachableRemote() } },
    });

    const pageChunkRequests: string[] = [];
    const { page, waitFor } = await open(host, async (page) => {
      await recordUnhandledRejections(page);
      page.on('request', (request) => {
        if (/\/page(-[\w-]+)?\.js$/.test(request.url())) pageChunkRequests.push(request.url());
      });
    });
    await waitFor(() => (window as any).__mfUnhandled.length > 0);

    expect(await page.locator('#app').textContent()).toBe('');
    // The chunk never evaluates against a failed remote, so it caches no evaluation error.
    expect(pageChunkRequests).toEqual([]);
    const unhandled = await page.evaluate(() => (window as any).__mfUnhandled as string[]);
    expect(unhandled.join('\n')).toMatch(/Failed to load script resources|RUNTIME-008/);
  }, 60_000);

  it('resolves a local dynamic import whose chunk uses a remote only as a type', async () => {
    const { app, open } = await createFederationTest();
    // Nothing serves the remote: the page must not need it.
    const host = await app({
      fixture: 'loaded-first-type-only-boundary-host',
      federation: { ...hostOptions, remotes: { remote1: await unreachableRemote() } },
    });

    const { page, pageErrors, waitFor } = await open(host);
    await waitFor(() => document.querySelector('#app')?.textContent !== '');

    expect(await page.locator('#app').textContent()).toBe('typed');
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it('does not evaluate the host entry when a static remote fails', async () => {
    const { app, open } = await createFederationTest();
    const host = await app({
      fixture: 'loaded-first-static-host',
      federation: { ...hostOptions, remotes: { remote1: await unreachableRemote() } },
    });

    const { page, pageErrors } = await open(host, recordUnhandledRejections);
    await page.waitForTimeout(500);

    expect(await page.locator('#app').textContent()).toBe('');
    const unhandled = await page.evaluate(() => (window as any).__mfUnhandled as string[]);
    expect([...pageErrors, ...unhandled].join('\n')).toMatch(
      /Failed to load script resources|RUNTIME-008/
    );
  }, 60_000);
});
