import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';
import { nodeModules, react } from './helpers/react';

const shared = { react: { singleton: true }, 'react-dom': { singleton: true } };

const counter = (id: string, label: string) => `import { useState } from 'react';
  export default function Counter() {
    const [count, setCount] = useState(0);
    return <button id="${id}" onClick={() => setCount(count + 1)}>${label} {count}</button>;
  }`;

it.each([
  ['a bundled', true],
  ['an unbundled', false],
])(
  'hot updates the components of a bundled host and %s remote',
  async (_, bundledDev) => {
    const { devApp, open } = await createFederationTest();
    const remote = await devApp({
      nodeModules,
      files: { 'main.js': '', 'Counter.jsx': counter('remote', 'before') },
      viteConfig: { plugins: [await react()], experimental: { bundledDev } },
      federation: {
        name: 'remote',
        exposes: { './Counter': './Counter.jsx' },
        shared,
        dev: { remoteHmr: true },
      },
    });
    const host = await devApp({
      nodeModules,
      files: {
        'index.html': '<div id="root"></div><script type="module" src="/main.jsx"></script>',
        'main.jsx': `import { createRoot } from 'react-dom/client';
          import HostCounter from './Counter.jsx';
          import RemoteCounter from 'remote/Counter';
          createRoot(document.getElementById('root')).render(<><HostCounter /><RemoteCounter /></>);`,
        'Counter.jsx': counter('host', 'before'),
      },
      remotes: { remote },
      viteConfig: { plugins: [await react()] },
      federation: { name: 'host', shared, dev: { remoteHmr: true } },
    });

    const { page, pageErrors, waitFor } = await open(host);
    await waitFor(() => document.querySelector('#remote'));
    await page.click('#host');
    await page.click('#remote');
    await host.writeFiles({ 'Counter.jsx': counter('host', 'after') });
    await remote.writeFiles({ 'Counter.jsx': counter('remote', 'after') });

    // A reload would reset the counts.
    await waitFor(() => document.body.innerText === 'after 1after 1');
    expect(pageErrors).toEqual([]);
  },
  60_000
);
