import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { version as viteVersion, type PluginOption } from 'vite';
import { describe, expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

const viteMajor = Number.parseInt(viteVersion, 10);
// plugin-react 6 needs Vite 8, plugin-react 5 supports the older ones.
const REACT_APP =
  viteMajor >= 8 ? 'examples/vite-webpack-rspack/dynamic-remote' : 'examples/vite-vite/vite-remote';
const nodeModules = `${REACT_APP}/node_modules`;

async function react(): Promise<PluginOption> {
  const { resolve } = createRequire(path.resolve(REACT_APP, 'package.json'));
  return (await import(pathToFileURL(resolve('@vitejs/plugin-react')).href)).default();
}

const counter = (label: string) => `
  import { useState } from 'react';
  export function Counter() {
    const [count, setCount] = useState(0);
    return <button onClick={() => setCount(count + 1)}>${label} {count}</button>;
  }
`;
const MOUNT = `
  import { createRoot } from 'react-dom/client';
  import { Counter } from './Counter.jsx';
  export const mount = (element) => createRoot(element).render(<Counter />);
`;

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
          'src/Counter.jsx': counter('before'),
          'src/mount.jsx': MOUNT,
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
        await remote.writeFiles({ 'src/Counter.jsx': counter('after') });
        await waitFor(() => document.querySelector('button')?.textContent === 'after 1');
        expect(refreshRuntimes).toEqual([hostHasReact ? host.origin : remote.origin]);
        expect(await page.evaluate(() => '__mfRemote' in Reflect.get(window, '$RefreshReg$'))).toBe(
          !hostHasReact
        );
      }
      expect(pageErrors).toEqual([]);
    }, 60_000);
  }
});
