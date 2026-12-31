import path from 'node:path';
import { build, version as viteVersion } from 'vite';
import { describe, expect, it } from 'vitest';
import { isRollupChunk } from './helpers/assertions';
import { createFederationTest, createViteConfig } from './helpers/federation';
import { createWorkspace, pkg } from './helpers/workspace';

const viteMajor = Number(viteVersion.split('.')[0]);
const isVite8Plus = viteMajor >= 8;

const files = {
  ...pkg(
    'react',
    { version: '19.2.4', main: './index.js' },
    {
      'index.js': `'use strict';\nmodule.exports = require('./cjs/react.production.js');\n`,
      'cjs/react.production.js': `'use strict';
exports.version = '19.2.4';
exports.createContext = function createContext(defaultValue) {
  return { _currentValue: defaultValue };
};
exports.useContext = function useContext(ctx) {
  return ctx._currentValue;
};
exports.createElement = function createElement(type, props, ...children) {
  return { type, props: { ...props, children } };
};
`,
    }
  ),
  ...pkg(
    'scheduler',
    { version: '0.26.0', main: './index.js' },
    {
      'index.js': `'use strict';
exports.scheduleWork = function scheduleWork(fn) {
  return fn();
};
`,
    }
  ),
  ...pkg(
    'react-dom',
    { version: '19.2.4', main: './index.js', peerDependencies: { react: '^19.2.4' } },
    {
      'index.js': `'use strict';\nexports.version = '19.2.4';\n`,
      'client.js': `'use strict';
const React = require('react');
const Scheduler = require('scheduler');
function renderNode(node) {
  if (typeof node === 'string') return node;
  if (typeof node.type === 'function') return renderNode(node.type(node.props));
  return (node.props.children || []).map(renderNode).join('');
}
exports.createRoot = function createRoot(container) {
  return {
    render(element) {
      Scheduler.scheduleWork(() => {
        if (!React.createElement) throw new Error('missing React');
        container.textContent = renderNode(element);
      });
    },
  };
};
`,
    }
  ),
  // ESM vendor library (like @emotion/react) that reads a shared React binding on module load.
  ...pkg(
    'theme-lib',
    { version: '1.0.0', type: 'module', main: './index.js' },
    {
      'index.js': `import { createContext, createElement, useContext } from 'react';
const ThemeContext = createContext({ color: 'default' });
export function ThemeProvider({ theme, children }) {
  ThemeContext._currentValue = theme;
  return createElement('div', null, ...(children || []));
}
export function useTheme() {
  return useContext(ThemeContext);
}
`,
    }
  ),
  // CJS vendor library that shares both CommonJS helpers and `scheduler` with the
  // `react-dom/client` fallback, exercising Rollup/Rolldown transitive dependency pulling.
  ...pkg(
    'cjs-vendor-lib',
    { version: '1.0.0', main: './index.js' },
    {
      'index.js': `'use strict';
const Scheduler = require('scheduler');
exports.formatColor = function formatColor(color) {
  return Scheduler.scheduleWork(() => '[' + color + ']');
};
`,
    }
  ),
  'index.html':
    '<!doctype html><div id="app"></div><script type="module" src="./main.js"></script>\n',
  'exposed-module.js': `import { createElement } from 'react';
import { useTheme } from 'theme-lib';
export function ThemeName() {
  return createElement('span', null, \`theme:\${useTheme().color}\`);
}
`,
  'main.js': `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider } from 'theme-lib';
import { formatColor } from 'cjs-vendor-lib';
import { ThemeName } from './exposed-module.js';

createRoot(document.querySelector('#app')).render(
  createElement(ThemeProvider, { theme: { color: formatColor('red') } }, createElement(ThemeName))
);
`,
};

describe('user vendor chunk with shared packages', () => {
  // Rolldown rejects `includeDependenciesRecursively: false` on a group under these signatures.
  it.runIf(isVite8Plus).each(['strict', 'exports-only'] as const)(
    'builds with preserveEntrySignatures %s',
    async (preserveEntrySignatures) => {
      const { createProject } = await createWorkspace();
      const root = await createProject('app', { files });
      await expect(
        build(
          createViteConfig({
            root,
            federation: {
              name: 'vendorChunkHost',
              exposes: { './ThemeName': './exposed-module.js' },
              shared: { react: { singleton: true }, 'react-dom': { singleton: true } },
            },
            viteConfig: {
              build: {
                write: false,
                rolldownOptions: {
                  input: path.join(root, 'main.js'),
                  preserveEntrySignatures,
                  output: { codeSplitting: { groups: [{ name: 'vendor', test: /node_modules/ }] } },
                },
              },
            },
          })
        )
      ).resolves.toBeDefined();
    }
  );

  it.each(
    (
      [
        ['html hostInit', 'html', false, false],
        ['entry hostInit', 'entry', false, false],
        // Without `exposes` the loadShare wrappers import their fallbacks statically.
        ['remotes and no exposes', 'html', true, false],
        ['options of the client environment', 'html', false, true],
      ] satisfies [string, 'html' | 'entry', boolean, boolean][]
    ).slice(0, viteMajor < 6 ? 3 : 4)
  )(
    'renders a host with %s whose vendor chunk contains libraries reading shared React on load',
    async (_label, hostInitInjectLocation, remotesOnly, perEnvironment) => {
      const { app, open } = await createFederationTest();
      const vendor = (id: string) => (id.includes('node_modules') ? 'vendor' : undefined);
      const build = isVite8Plus
        ? {
            rolldownOptions: {
              output: { codeSplitting: { groups: [{ name: 'vendor', test: /node_modules/ }] } },
            },
          }
        : { rollupOptions: { output: { manualChunks: vendor } } };
      const host = await app({
        files,
        federation: {
          name: 'vendorChunkHost',
          hostInitInjectLocation,
          ...(remotesOnly
            ? {
                remotes: {
                  remote: {
                    type: 'module',
                    name: 'remote',
                    entry: 'http://127.0.0.1:9/remoteEntry.js',
                  },
                },
              }
            : { exposes: { './ThemeName': './exposed-module.js' } }),
          shared: {
            react: { singleton: true },
            'react-dom': { singleton: true },
            ...(remotesOnly ? { 'theme-lib': {} } : {}),
          },
        },
        viteConfig: perEnvironment ? { environments: { client: { build } } } : { build },
      });

      const chunks = host.output.filter(isRollupChunk);
      const vendorChunk = chunks.find((chunk) => chunk.name === 'vendor');
      expect(vendorChunk).toBeDefined();
      expect(vendorChunk!.moduleIds.some((id) => id.includes('theme-lib'))).toBe(!remotesOnly);
      expect(vendorChunk!.moduleIds.some((id) => id.includes('cjs-vendor-lib'))).toBe(true);
      // Federation runtime, shared fallbacks, and their transitive deps stay out of vendor.
      expect(
        vendorChunk!.moduleIds.some(
          (id) =>
            id.includes('@module-federation') ||
            /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/.test(id)
        )
      ).toBe(false);
      // Shares stay out of the runtime chunk: there they would load with the runtime and
      // close a cycle with their loadShare wrappers.
      expect(
        chunks
          .filter((chunk) => chunk.name === 'mf-runtime')
          .flatMap((chunk) => chunk.moduleIds)
          .filter((id) =>
            /[\\/]node_modules[\\/](?:react|react-dom|scheduler|theme-lib)[\\/]/.test(id)
          )
      ).toEqual([]);
      // Vendor must not pull in lazy fallback chunks, and federation/fallback chunks must not import vendor.
      expect(vendorChunk!.imports.some((dep) => dep.includes('__prebuild__'))).toBe(false);
      for (const chunk of chunks) {
        if (
          chunk.fileName === 'remoteEntry.js' ||
          chunk.fileName.includes('hostInit') ||
          chunk.fileName.includes('localSharedImportMap') ||
          chunk.fileName.includes('__prebuild__') ||
          chunk.fileName.includes('mf-runtime')
        ) {
          expect(chunk.imports).not.toContain(vendorChunk!.fileName);
        }
      }

      const { page, pageErrors, waitFor } = await open(host);
      await waitFor(() => (document.querySelector('#app')?.textContent?.length ?? 0) > 0);
      expect(pageErrors).toEqual([]);
      expect(await page.locator('#app').textContent()).toBe('theme:[red]');
    },
    60_000
  );
});
