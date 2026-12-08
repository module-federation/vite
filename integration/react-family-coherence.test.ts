import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModuleFederationOptions } from '../src/utils/normalizeModuleFederationOptions';
import { buildFixture } from './helpers/build';

const fromReactExample = createRequire(
  new URL('../examples/vite-vite/vite-host/package.json', import.meta.url)
);
const diagnosticText = 'The React shared entries are not coherent.';

describe('React family diagnostics during a Vite build', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.resolve('node_modules/.react-family-'));
    const modules = path.join(root, 'node_modules');
    mkdirSync(modules);
    for (const name of ['react', 'react-dom']) {
      const packageRoot = path.dirname(fromReactExample.resolve(`${name}/package.json`));
      symlinkSync(packageRoot, path.join(modules, name), 'junction');
    }
    writeFileSync(path.join(root, 'package.json'), '{}');
    writeFileSync(
      path.join(root, 'index.html'),
      '<div id="root"></div><script type="module" src="/main.js"></script>'
    );
    writeFileSync(
      path.join(root, 'main.js'),
      `import { createElement, useState } from 'react';
       import { createRoot } from 'react-dom/client';
       function App() {
         const [label] = useState('React family fixture');
         return createElement('p', null, label);
       }
       createRoot(document.getElementById('root')).render(createElement(App));`
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  async function buildAndReadWarnings(shared: ModuleFederationOptions['shared']) {
    const warn = vi.spyOn(console, 'warn');
    const output = await buildFixture({
      mfOptions: { name: 'reactFamilyFixture', shared },
      viteConfig: { root, configFile: false, build: { target: 'esnext' } },
    });
    expect(output.output.some((file) => file.type === 'chunk' && file.isEntry)).toBe(true);
    return warn.mock.calls
      .map(([message]) => String(message))
      .filter((message) => message.includes(diagnosticText));
  }

  it('builds the review reproduction without warning for per-package strictVersion', async () => {
    const warnings = await buildAndReadWarnings({
      react: { singleton: true, strictVersion: true },
      'react-dom': { singleton: true },
    });
    expect(warnings).toEqual([]);
  });

  it('emits a warning but still builds when shared singleton settings actually differ', async () => {
    const warnings = await buildAndReadWarnings({
      react: { singleton: true, strictVersion: true },
      'react-dom': { singleton: false, strictVersion: true },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('singleton differs');
  });
});
