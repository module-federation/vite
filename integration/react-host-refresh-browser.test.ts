import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { version as viteVersion } from 'vite';
import { expect, it } from 'vitest';
import { createFederationTest } from './helpers/federation';

// plugin-react 6 needs Vite 8, plugin-react 5 supports the older ones.
const REACT_APP =
  Number.parseInt(viteVersion, 10) >= 8
    ? 'examples/vite-webpack-rspack/dynamic-remote'
    : 'examples/vite-vite/vite-remote';

const app = (label: string) => `
  import { useState } from 'react';
  import { suffix } from 'remote/suffix';
  export default function App() {
    const [count, setCount] = useState(0);
    return <button onClick={() => setCount(count + 1)}>${label} {count}{suffix}</button>;
  }
`;

it('hot updates a component that statically imports a remote', async () => {
  const { app: buildApp, devApp, open } = await createFederationTest();
  const { resolve } = createRequire(path.resolve(REACT_APP, 'package.json'));
  const { default: react } = await import(pathToFileURL(resolve('@vitejs/plugin-react')).href);

  const remote = await buildApp({
    files: { 'main.js': '', 'suffix.js': `export const suffix = '!';` },
    federation: { name: 'remote', exposes: { './suffix': './suffix.js' } },
  });
  const host = await devApp({
    nodeModules: `${REACT_APP}/node_modules`,
    files: {
      'index.html': '<div id="root"></div><script type="module" src="/main.jsx"></script>',
      'main.jsx': `import { createRoot } from 'react-dom/client'; import App from './App.jsx';
        createRoot(document.getElementById('root')).render(<App />);`,
      'App.jsx': app('before'),
    },
    remotes: { remote },
    viteConfig: { plugins: [react()] },
    federation: { name: 'host', shared: { react: { singleton: true } } },
  });

  const { page, waitFor } = await open(host);
  await waitFor(() => document.querySelector('button')?.textContent === 'before 0!');
  await page.click('button');
  await host.writeFiles({ 'App.jsx': app('after') });

  // A reload would reset the count.
  await waitFor(() => document.querySelector('button')?.textContent?.startsWith('after'));
  expect(await page.textContent('button')).toBe('after 1!');
}, 60_000);
