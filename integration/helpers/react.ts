import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { version as viteVersion, type PluginOption } from 'vite';

// plugin-react 6 needs Vite 8, plugin-react 5 supports the older ones.
const REACT_APP =
  Number.parseInt(viteVersion, 10) >= 8
    ? 'examples/vite-webpack-rspack/dynamic-remote'
    : 'examples/vite-vite/vite-remote';

/** The `nodeModules` of a test app that uses React. */
export const nodeModules = `${REACT_APP}/node_modules`;

/** The `@vitejs/plugin-react` that fits the Vite version under test. */
export async function react(): Promise<PluginOption> {
  const { resolve } = createRequire(path.resolve(REACT_APP, 'package.json'));
  return (await import(pathToFileURL(resolve('@vitejs/plugin-react')).href)).default();
}

/** A button that shows `label` and its clicks, which survive only if Fast Refresh applies an edit. */
export const counter = (label: string) => ({
  'src/Counter.jsx': `
    import { useState } from 'react';
    export function Counter() {
      const [count, setCount] = useState(0);
      return <button onClick={() => setCount(count + 1)}>${label} {count}</button>;
    }
  `,
});

/** Exposed by a remote to render its `counter()` in a host without React. */
export const MOUNT = {
  'src/mount.jsx': `
    import { createRoot } from 'react-dom/client';
    import { Counter } from './Counter.jsx';
    export const mount = (element) => createRoot(element).render(<Counter />);
  `,
};
