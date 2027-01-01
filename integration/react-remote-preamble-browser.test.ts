import { version as viteVersion } from 'vite';
import { describe, expect, it } from 'vitest';
import { bundledDev, createFederationTest } from './helpers/federation';
import { counter, MOUNT, nodeModules, react } from './helpers/react';

describe(`React remotes in a dev host (Vite ${viteVersion})`, () => {
  for (const { hostHasReact, remoteHmr } of [
    { hostHasReact: false, remoteHmr: false },
    { hostHasReact: false, remoteHmr: true },
    { hostHasReact: true, remoteHmr: true },
  ]) {
    it(`renders with hostHasReact: ${hostHasReact}, remoteHmr: ${remoteHmr}`, async () => {
      const { devApp, open } = await createFederationTest();
      const shared = { react: { singleton: true }, 'react-dom': { singleton: true } };
      const remote = await devApp({
        nodeModules,
        files: {
          'index.html': '<div id="root"></div><script type="module" src="/src/main.js"></script>\n',
          'src/main.js': `import { mount } from './mount.jsx';\nmount(document.getElementById('root'));\n`,
          ...counter('before'),
          ...MOUNT,
        },
        viteConfig: { plugins: [await react()] },
        federation: {
          name: 'reactRemote',
          exposes: { './Counter': './src/mount.jsx' },
          shared,
          dev: { remoteHmr },
        },
      });
      const host = await devApp({
        // Both servers run in this process and look up packages from the last root.
        nodeModules,
        files: {
          'index.html': '<div id="root"></div><script type="module" src="/src/main.js"></script>\n',
          'src/main.js': `import('reactRemote/Counter').then(({ mount }) => mount(document.getElementById('root')));\n`,
        },
        remotes: { reactRemote: remote },
        viteConfig: hostHasReact ? { plugins: [await react()] } : {},
        federation: {
          name: 'plainHost',
          ...(hostHasReact ? { shared } : {}),
          dev: { remoteHmr: hostHasReact },
        },
      });

      const refreshRuntimes: string[] = [];
      const { page, pageErrors, waitFor } = await open(host, (page) =>
        page.on('response', async (response) => {
          if (!response.ok() || !/react-refresh/.test(response.url())) return;
          if (/function performReactRefresh/.test(await response.text())) {
            refreshRuntimes.push(new URL(response.url()).origin);
          }
        })
      );
      await waitFor(() => document.querySelector('button')?.textContent === 'before 0');
      await page.click('button');
      await waitFor(() => document.querySelector('button')?.textContent === 'before 1');

      if (remoteHmr) {
        // The count survives only if Fast Refresh applies the update.
        await remote.writeFiles(counter('after'));
        await waitFor(() => document.querySelector('button')?.textContent === 'after 1');
        if (!bundledDev)
          expect(refreshRuntimes).toEqual([hostHasReact ? host.origin : remote.origin]);
        expect(await page.evaluate(() => '__mfRemote' in Reflect.get(window, '$RefreshReg$'))).toBe(
          !hostHasReact
        );
      }
      expect(pageErrors).toEqual([]);
    }, 60_000);
  }

  for (const hostHasReact of [true, false]) {
    it(`hot updates a remote on the origin of the host with hostHasReact: ${hostHasReact}`, async () => {
      const { devApp, open } = await createFederationTest();
      const shared = { react: { singleton: true }, 'react-dom': { singleton: true } };
      const remote = await devApp({
        nodeModules,
        files: { 'main.js': '', ...counter('before'), ...MOUNT },
        viteConfig: { base: '/remote/', plugins: [await react()] },
        federation: {
          name: 'reactRemote',
          exposes: { './Counter': './src/mount.jsx' },
          shared,
          dev: { remoteHmr: true },
        },
      });
      const host = await devApp({
        nodeModules,
        files: {
          'index.html': '<div id="root"></div><script type="module" src="/src/main.js"></script>\n',
          'src/main.js': `import('reactRemote/Counter').then(({ mount }) => mount(document.getElementById('root')));\n`,
        },
        viteConfig: {
          plugins: hostHasReact ? [await react()] : [],
          server: { proxy: { '/remote/': { target: remote.origin, ws: true } } },
        },
        federation: {
          name: 'plainHost',
          remotes: {
            reactRemote: { name: 'reactRemote', type: 'module', entry: '/remote/remoteEntry.js' },
          },
          ...(hostHasReact ? { shared } : {}),
          dev: { remoteHmr: true },
        },
      });

      const { page, pageErrors, waitFor } = await open(host);
      await waitFor(() => document.querySelector('button')?.textContent === 'before 0');
      await page.click('button');
      await waitFor(() => document.querySelector('button')?.textContent === 'before 1');

      // The count survives only if Fast Refresh applies the update.
      await remote.writeFiles(counter('after'));
      await waitFor(() => document.querySelector('button')?.textContent === 'after 1');
      expect(pageErrors).toEqual([]);
    }, 60_000);
  }
});
