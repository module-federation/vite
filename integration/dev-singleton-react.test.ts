import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { version as viteVersion } from 'vite';
import { describe, expect, it, onTestFinished } from 'vitest';
import { bundledDev, createFederationTest } from './helpers/federation';
import { createWorkspace } from './helpers/workspace';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const VITE_CLI = path.join(REPO_ROOT, 'node_modules/vite/bin/vite.js');

const nodeModules = 'examples/vite-webpack-rspack/remote/node_modules';

const INDEX_HTML = '<div id="root"></div>\n<script type="module" src="/src/main.js"></script>\n';

const issue913Files = {
  'index.html': INDEX_HTML,
  'src/main.js': `import React from 'react';
import { createRoot } from 'react-dom/client';

window.__issue913HostReact = React;
const { default: RemoteHookComponent } = await import('issue913Remote/HookComponent');
createRoot(document.querySelector('#root')).render(
  React.createElement(RemoteHookComponent, { hostReact: React })
);
`,
  'src/RemoteHookComponent.js': `import React, { useState } from 'react';

window.__issue913RemoteReact = React;
export default function RemoteHookComponent({ hostReact }) {
  const [renderCount] = useState(1);
  return React.createElement(
    'div',
    { id: 'singleton-result' },
    \`${'${React.version}:${renderCount}:${String(hostReact === React)}'}\`
  );
}
`,
};

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 5_000))]);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

async function startCliServer(
  root: string,
  configFile: string,
  extraEnv: NodeJS.ProcessEnv = {}
): Promise<{ origin: string }> {
  const cacheDir = path.join(root, 'node_modules', `.vite-${configFile}`);
  const output: string[] = [];
  const child = spawn(
    process.execPath,
    [VITE_CLI, '--config', configFile, '--host', '127.0.0.1', '--port', '0'],
    {
      cwd: root,
      env: { ...process.env, ...extraEnv, ISSUE_913_CACHE_DIR: cacheDir, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  child.stdout?.on('data', (chunk) => output.push(String(chunk)));
  child.stderr?.on('data', (chunk) => output.push(String(chunk)));
  onTestFinished(() => stopChild(child), 60_000);

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Vite child exited with ${child.exitCode}:\n${output.join('')}`);
    }
    const origin = output.join('').match(/http:\/\/127\.0\.0\.1:\d+(?=\/)/)?.[0];
    if (origin) return { origin };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Vite child did not become ready:\n${output.join('')}`);
}

async function fetchModuleGraph(origin: string, entry: string): Promise<Map<string, string>> {
  const modules = new Map<string, string>();
  const pending = [entry];

  while (pending.length > 0 && modules.size < 150) {
    const moduleUrl = pending.shift()!;
    if (modules.has(moduleUrl)) continue;

    const response = await fetch(new URL(moduleUrl, origin));
    expect(response.status, moduleUrl).toBe(200);
    const source = await response.text();
    modules.set(moduleUrl, source);

    const imports = [
      ...source.matchAll(/(?:import|export)\s+(?:[^'";]*?\s+from\s*)?["']([^"']+)["']/g),
      ...source.matchAll(/import\s*\(\s*["']([^"']+)["']\s*\)/g),
    ];
    for (const match of imports) {
      const specifier = match[1];
      if (specifier.startsWith('/') && !modules.has(specifier)) pending.push(specifier);
    }
  }

  return modules;
}

describe(`singleton React dev fallback (Vite ${viteVersion})`, () => {
  it('boots on first load with a nested static remote import (#1056)', async () => {
    const { devApp, open } = await createFederationTest();
    const remote = await devApp({
      remove: ['index.html'],
      files: { 'src/value.js': "export default 'ready';\n" },
      federation: { name: 'issue1056Remote', exposes: { './value': './src/value.js' } },
    });
    const host = await devApp({
      files: {
        'index.html': '<script type="module" src="/src/main.js"></script>\n',
        'src/main.js': "import './store';\n",
        'src/store/index.js':
          "import value from 'issue1056Remote/value';\nwindow.__issue1056Result = value;\n",
      },
      remotes: { issue1056Remote: remote },
      federation: { name: 'issue1056Host' },
    });

    const { pageErrors, waitFor } = await open(host);
    await waitFor(() => window.__issue1056Result === 'ready');
    expect(pageErrors).toEqual([]);
  }, 60_000);

  it('boots on first load when a remote-only singleton imports jsx-dev-runtime (#1104)', async () => {
    const { devApp, open } = await createFederationTest();
    const host = await devApp({
      nodeModules,
      files: {
        'index.html': INDEX_HTML,
        'src/main.js': `import { jsxDEV } from 'react/jsx-dev-runtime';

const element = jsxDEV('div', { children: 'ready' }, undefined, false, undefined, undefined);
window.__issue1104Result = element.type === 'div' ? 'ready' : 'invalid';
document.body.textContent = window.__issue1104Result;
`,
        'src/Issue1104App.js': 'export default function Issue1104App() { return null; }\n',
      },
      federation: {
        name: 'issue1104Host',
        exposes: { './App': './src/Issue1104App.js' },
        shared: { react: { singleton: true } },
      },
    });

    const { pageErrors, waitFor } = await open(host);
    await waitFor(() => window.__issue1104Result === 'ready');
    expect(pageErrors).toEqual([]);
  }, 60_000);

  // `build.rollupOptions.input` / `build.rolldownOptions.input` are build-only
  // options, but pluginAddEntry reads them to pick the dev-time HTML entry too:
  // when one resolves to a non-HTML file
  // (e.g. a remote-only container whose input is its own exposed module, built
  // separately from the page the dev server serves), htmlFilePath stays unset
  // and the host-init bootstrap is never injected into index.html. That
  // bootstrap is what runs the shared-singleton seeding pass before the entry
  // evaluates, so without it a synchronous consumer sees an undefined binding
  // exactly like #1104 -- just reached through the wrong-target injection
  // instead of a missing preload.
  // Bundled dev bundles exactly this input, so there is no other page to serve.
  it.skipIf(bundledDev).each(['rollupOptions', 'rolldownOptions'] as const)(
    'boots on first load when build.%s.input targets a non-HTML file',
    async (inputOption) => {
      const { devApp, open } = await createFederationTest();
      const host = await devApp({
        nodeModules,
        files: {
          'index.html': INDEX_HTML,
          'src/main.js': `import { jsxDEV } from 'react/jsx-dev-runtime';

const element = jsxDEV('div', { children: 'ready' }, undefined, false, undefined, undefined);
window.__issueBuildInputResult = element.type === 'div' ? 'ready' : 'invalid';
document.body.textContent = window.__issueBuildInputResult;
`,
          'src/IssueBuildInputApp.js':
            'export default function IssueBuildInputApp() { return null; }\n',
        },
        // The build target (the exposed module) deliberately differs from the
        // dev entry (src/main.js) that index.html actually loads.
        viteConfig: { build: { [inputOption]: { input: './src/IssueBuildInputApp.js' } } },
        federation: {
          name: 'issueBuildInputHost',
          exposes: { './App': './src/IssueBuildInputApp.js' },
          shared: { react: { singleton: true } },
        },
      });

      const { pageErrors, waitFor } = await open(host);
      await waitFor(() => window.__issueBuildInputResult === 'ready');
      expect(pageErrors).toEqual([]);
    },
    60_000
  );

  // Bundled dev has no dependency optimizer.
  it.skipIf(bundledDev)('serves an optimized ESM React provider', async () => {
    const { devApp } = await createFederationTest();
    const { origin } = await devApp({
      nodeModules,
      files: issue913Files,
      federation: { name: 'issue913Provider', shared: { react: { singleton: true } } },
    });

    const modules = await fetchModuleGraph(origin, '/src/RemoteHookComponent.js');
    const urls = [...modules.keys()];
    const sources = [...modules.values()];
    const reactPrebuild = [...modules].find(([url]) => url.includes('__prebuild__react__prebuild'));
    const optimizedReactUrl = urls.find((url) => /\/deps\/react\.js(?:\?|$)/.test(url));

    expect(sources.some((source) => source.includes('loadShare'))).toBe(true);
    expect(reactPrebuild).toBeDefined();
    expect(reactPrebuild?.[1]).toMatch(/\/deps\/react\.js(?:\?|["'])/);
    expect(urls.some((url) => /\/react\/index\.js(?:\?|$)/.test(url))).toBe(false);
    expect(optimizedReactUrl, JSON.stringify(urls, null, 2)).toBeDefined();
  });

  it('keeps one React instance while rendering a remote hook component', async () => {
    const { createProject } = await createWorkspace();
    const { open } = await createFederationTest();
    const pluginEntry = path.join(REPO_ROOT, 'src/index.ts');
    const ssrEntryLoaderEntry = path.join(REPO_ROOT, 'src/utils/ssrEntryLoader.ts');
    const root = await createProject('issue913', {
      nodeModules,
      files: {
        ...issue913Files,
        'vite.remote.config.js': `import { federation } from ${JSON.stringify(pluginEntry)};

export default {
  cacheDir: process.env.ISSUE_913_CACHE_DIR,
  resolve: {
    alias: {
      '@module-federation/vite/ssrEntryLoader': ${JSON.stringify(ssrEntryLoaderEntry)},
    },
  },
  plugins: [federation({
    name: 'issue913Remote',
    filename: 'remoteEntry.js',
    exposes: { './HookComponent': './src/RemoteHookComponent.js' },
    dts: false,
    shared: {
      react: { singleton: true },
      'react-dom': { singleton: true },
    },
  })],
};
`,
        'vite.host.config.js': `import { federation } from ${JSON.stringify(pluginEntry)};

export default {
  cacheDir: process.env.ISSUE_913_CACHE_DIR,
  resolve: {
    alias: {
      '@module-federation/vite/ssrEntryLoader': ${JSON.stringify(ssrEntryLoaderEntry)},
    },
  },
  plugins: [federation({
    name: 'issue913Host',
    remotes: {
      issue913Remote: {
        type: 'module',
        name: 'issue913Remote',
        entry: \`${'${process.env.ISSUE_913_REMOTE_ORIGIN}'}/remoteEntry.js\`,
      },
    },
    dts: false,
    shared: {
      react: { singleton: true },
      'react-dom': { singleton: true },
    },
  })],
};
`,
      },
    });
    const remote = await startCliServer(root, 'vite.remote.config.js');
    const host = await startCliServer(root, 'vite.host.config.js', {
      ISSUE_913_REMOTE_ORIGIN: remote.origin,
    });

    const requests: string[] = [];
    const { page, pageErrors, consoleErrors, waitFor } = await open(host, (page) =>
      page.on('request', (request) => requests.push(request.url()))
    );
    await waitFor(() => document.querySelector('#singleton-result'));
    await expect(page.locator('#singleton-result').textContent()).resolves.toMatch(
      /^\d+\.\d+\.\d+:1:true$/
    );
    await expect(
      page.evaluate(() => window.__issue913HostReact === window.__issue913RemoteReact)
    ).resolves.toBe(true);
    expect(requests.some((url) => url.includes('/react/compiler-runtime.js'))).toBe(false);
    expect(pageErrors).toEqual([]);
    expect(
      consoleErrors.filter((error) => /invalid hook call|module is not defined/i.test(error))
    ).toEqual([]);
  }, 60_000);
});

describe('runtime-registered TypeScript source singleton', () => {
  it('shares named exports and module state with two registered remotes', async () => {
    const { createProject } = await createWorkspace();
    const { devApp, open } = await createFederationTest();
    const sharedRoot = await createProject('shared-lib', {
      files: {
        'shared-lib.ts': `export const MODULE_INSTANCE_ID = Math.random().toString(36);
export const registry = new WeakMap<object, any>();
export const registerRef = (key: object, value: any) => registry.set(key, value);
export const getRef = (key: object) => registry.get(key);
`,
      },
    });
    const shared = {
      'issue978-shared': {
        import: path.join(sharedRoot, 'shared-lib.ts'),
        singleton: true,
        requiredVersion: false,
      },
    } as const;
    const remoteInfo = `import { MODULE_INSTANCE_ID, getRef } from 'issue978-shared';
export const getRemoteInfo = (key: object) => ({
  instanceId: MODULE_INSTANCE_ID,
  value: getRef(key),
});
`;
    const remoteOne = await devApp({
      remove: ['index.html'],
      files: { 'src/RemoteOne.ts': remoteInfo },
      federation: {
        name: 'issue978RemoteOne',
        manifest: true,
        exposes: { './info': './src/RemoteOne.ts' },
        shared,
      },
    });
    const remoteTwo = await devApp({
      remove: ['index.html'],
      files: { 'src/RemoteTwo.ts': remoteInfo },
      federation: {
        name: 'issue978RemoteTwo',
        manifest: true,
        exposes: { './info': './src/RemoteTwo.ts' },
        shared,
      },
    });
    const host = await devApp({
      files: {
        'index.html':
          '<div id="root"></div>\n<script type="module" src="/src/singleton-main.ts"></script>\n',
        'src/singleton-main.ts': `import { loadRemote, registerRemotes } from '@module-federation/runtime';
import { MODULE_INSTANCE_ID, getRef, registerRef } from 'issue978-shared';

const key = {};
registerRef(key, 'host-value');
registerRemotes([
  { name: 'issue978RemoteOne', entry: '${remoteOne.origin}/mf-manifest.json' },
  { name: 'issue978RemoteTwo', entry: '${remoteTwo.origin}/mf-manifest.json' },
]);

const [remoteOne, remoteTwo] = await Promise.all([
  loadRemote('issue978RemoteOne/info'),
  loadRemote('issue978RemoteTwo/info'),
]);
const one = remoteOne.getRemoteInfo(key);
const two = remoteTwo.getRemoteInfo(key);
window.__issue978Result = {
  hostId: MODULE_INSTANCE_ID,
  remoteOneId: one.instanceId,
  remoteTwoId: two.instanceId,
  remoteOneValue: one.value,
  remoteTwoValue: two.value,
  hostValue: getRef(key),
};
`,
      },
      federation: { name: 'issue978Host', shared },
    });

    const { page, pageErrors, waitFor } = await open(host);
    await waitFor(() => window.__issue978Result !== undefined);

    const result = await page.evaluate(() => window.__issue978Result);
    expect(result).toMatchObject({
      hostId: expect.any(String),
      remoteOneValue: 'host-value',
      remoteTwoValue: 'host-value',
      hostValue: 'host-value',
    });
    expect(result?.remoteOneId).toBe(result?.hostId);
    expect(result?.remoteTwoId).toBe(result?.hostId);
    expect(pageErrors).toEqual([]);
  }, 60_000);
});

declare global {
  interface Window {
    __issue1056Result?: string;
    __issue1104Result?: string;
    __issueBuildInputResult?: string;
    __issue913HostReact?: unknown;
    __issue913RemoteReact?: unknown;
    __issue978Result?: {
      hostId: string;
      remoteOneId: string;
      remoteTwoId: string;
      remoteOneValue: unknown;
      remoteTwoValue: unknown;
      hostValue: unknown;
    };
  }
}
