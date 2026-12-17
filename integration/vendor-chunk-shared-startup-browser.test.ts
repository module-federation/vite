import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build, version as viteVersion } from 'vite';
import { describe, expect, it } from 'vitest';
import { federation } from '../src';
import { isRollupChunk } from './helpers/assertions';
import { createBrowser, serveDirectory, type StaticServer } from './helpers/browser';

const isVite8Plus = Number(viteVersion.split('.')[0]) >= 8;

async function createVendorChunkApp(root: string) {
  await mkdir(path.join(root, 'node_modules/react/cjs'), { recursive: true });
  await mkdir(path.join(root, 'node_modules/scheduler'), { recursive: true });
  await mkdir(path.join(root, 'node_modules/react-dom'), { recursive: true });
  await mkdir(path.join(root, 'node_modules/theme-lib'), { recursive: true });
  await mkdir(path.join(root, 'node_modules/cjs-vendor-lib'), { recursive: true });

  await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'vendor-chunk-host' }));

  await writeFile(
    path.join(root, 'node_modules/react/package.json'),
    JSON.stringify({ name: 'react', version: '19.2.4', main: './index.js' })
  );
  await writeFile(
    path.join(root, 'node_modules/react/index.js'),
    `'use strict';\nmodule.exports = require('./cjs/react.production.js');\n`
  );
  await writeFile(
    path.join(root, 'node_modules/react/cjs/react.production.js'),
    `'use strict';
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
`
  );

  await writeFile(
    path.join(root, 'node_modules/scheduler/package.json'),
    JSON.stringify({ name: 'scheduler', version: '0.26.0', main: './index.js' })
  );
  await writeFile(
    path.join(root, 'node_modules/scheduler/index.js'),
    `'use strict';
exports.scheduleWork = function scheduleWork(fn) {
  return fn();
};
`
  );

  await writeFile(
    path.join(root, 'node_modules/react-dom/package.json'),
    JSON.stringify({
      name: 'react-dom',
      version: '19.2.4',
      main: './index.js',
      peerDependencies: { react: '^19.2.4' },
    })
  );
  await writeFile(
    path.join(root, 'node_modules/react-dom/index.js'),
    `'use strict';\nexports.version = '19.2.4';\n`
  );
  await writeFile(
    path.join(root, 'node_modules/react-dom/client.js'),
    `'use strict';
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
`
  );

  // ESM vendor library (like @emotion/react) that reads a shared React binding on module load.
  await writeFile(
    path.join(root, 'node_modules/theme-lib/package.json'),
    JSON.stringify({
      name: 'theme-lib',
      version: '1.0.0',
      type: 'module',
      main: './index.js',
    })
  );
  await writeFile(
    path.join(root, 'node_modules/theme-lib/index.js'),
    `import { createContext, createElement, useContext } from 'react';
const ThemeContext = createContext({ color: 'default' });
export function ThemeProvider({ theme, children }) {
  ThemeContext._currentValue = theme;
  return createElement('div', null, ...(children || []));
}
export function useTheme() {
  return useContext(ThemeContext);
}
`
  );

  // CJS vendor library that shares both CommonJS helpers and `scheduler` with the
  // `react-dom/client` fallback, exercising Rollup/Rolldown transitive dependency pulling.
  await writeFile(
    path.join(root, 'node_modules/cjs-vendor-lib/package.json'),
    JSON.stringify({
      name: 'cjs-vendor-lib',
      version: '1.0.0',
      main: './index.js',
    })
  );
  await writeFile(
    path.join(root, 'node_modules/cjs-vendor-lib/index.js'),
    `'use strict';
const Scheduler = require('scheduler');
exports.formatColor = function formatColor(color) {
  return Scheduler.scheduleWork(() => '[' + color + ']');
};
`
  );

  await writeFile(
    path.join(root, 'index.html'),
    '<!doctype html><div id="app"></div><script type="module" src="./main.js"></script>\n'
  );
  await writeFile(
    path.join(root, 'exposed-module.js'),
    `import { createElement } from 'react';
import { useTheme } from 'theme-lib';
export function ThemeName() {
  return createElement('span', null, \`theme:\${useTheme().color}\`);
}
`
  );
  await writeFile(
    path.join(root, 'main.js'),
    `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider } from 'theme-lib';
import { formatColor } from 'cjs-vendor-lib';
import { ThemeName } from './exposed-module.js';

createRoot(document.querySelector('#app')).render(
  createElement(ThemeProvider, { theme: { color: formatColor('red') } }, createElement(ThemeName))
);
`
  );
}

describe('user vendor chunk with shared packages', () => {
  // Rolldown rejects `includeDependenciesRecursively: false` on a group under these signatures.
  it.runIf(isVite8Plus).each(['strict', 'exports-only'] as const)(
    'builds with preserveEntrySignatures %s',
    async (preserveEntrySignatures) => {
      const workspace = await mkdtemp(path.join(tmpdir(), 'mf-vendor-chunk-signatures-'));
      try {
        await createVendorChunkApp(workspace);
        await expect(
          build({
            root: workspace,
            logLevel: 'silent',
            build: {
              write: false,
              target: 'chrome91',
              rolldownOptions: {
                input: path.join(workspace, 'main.js'),
                preserveEntrySignatures,
                output: { codeSplitting: { groups: [{ name: 'vendor', test: /node_modules/ }] } },
              },
            } as never,
            plugins: [
              federation({
                name: 'vendorChunkHost',
                filename: 'remoteEntry.js',
                exposes: { './ThemeName': path.join(workspace, 'exposed-module.js') },
                shared: { react: { singleton: true }, 'react-dom': { singleton: true } },
                dts: false,
              }),
            ],
          })
        ).resolves.toBeDefined();
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    }
  );

  it.each([
    ['html hostInit', 'html' as const, false],
    ['entry hostInit', 'entry' as const, false],
    // Without `exposes` the loadShare wrappers import their fallbacks statically.
    ['remotes and no exposes', 'html' as const, true],
  ])(
    'renders a host with %s whose vendor chunk contains libraries reading shared React on load',
    async (_label, hostInitInjectLocation, remotesOnly) => {
      const workspace = await mkdtemp(path.join(tmpdir(), 'mf-vendor-chunk-startup-'));
      let server: StaticServer | undefined;
      let browser: Awaited<ReturnType<typeof createBrowser>> | undefined;

      try {
        const appRoot = path.join(workspace, 'app');
        const outDir = path.join(workspace, 'dist');
        await createVendorChunkApp(appRoot);

        const vendor = (id: string) => (id.includes('node_modules') ? 'vendor' : undefined);
        const output = await build({
          root: appRoot,
          logLevel: 'silent',
          build: {
            outDir,
            emptyOutDir: true,
            target: 'chrome91',
            ...(isVite8Plus
              ? {
                  rolldownOptions: {
                    output: {
                      codeSplitting: {
                        groups: [{ name: 'vendor', test: /node_modules/ }],
                      },
                    },
                  },
                }
              : {
                  rollupOptions: {
                    output: {
                      manualChunks: vendor,
                    },
                  },
                }),
          } as never,
          plugins: [
            federation({
              name: 'vendorChunkHost',
              filename: 'remoteEntry.js',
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
                : { exposes: { './ThemeName': path.join(appRoot, 'exposed-module.js') } }),
              shared: {
                react: { singleton: true },
                'react-dom': { singleton: true },
                ...(remotesOnly ? { 'theme-lib': {} } : {}),
              },
              dts: false,
            }),
          ],
        });

        expect(Array.isArray(output)).toBe(false);
        const chunks = (output as { output: unknown[] }).output.filter(
          isRollupChunk as never
        ) as Array<{
          name: string;
          fileName: string;
          imports: string[];
          moduleIds: string[];
        }>;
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

        server = await serveDirectory(outDir);
        browser = await createBrowser();
        const page = await browser.newPage();
        const pageErrors: string[] = [];
        page.on('pageerror', (error) => pageErrors.push(error.message));

        await page.goto(server.origin);
        await page
          .waitForFunction(
            () => (document.querySelector('#app')?.textContent?.length ?? 0) > 0,
            null,
            { timeout: 5_000 }
          )
          .catch(() => {});

        expect(pageErrors).toEqual([]);
        expect(await page.locator('#app').textContent()).toBe('theme:[red]');
      } finally {
        await browser?.close();
        await server?.close();
        await rm(workspace, { recursive: true, force: true });
      }
    },
    60_000
  );
});
